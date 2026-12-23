import { guideDate } from '@reconplus/contracts/sandbox.js'
import { isDeepStrictEqual } from 'node:util'
import { movementEvent } from '@reconplus/contracts/payments.js'
import { ref } from '@reconplus/contracts/provider.js'
import { journalFact } from '@reconplus/contracts/settlement.js'
import { consumeIn } from '@reconplus/messaging/delivery.js'
import {
  BusinessConflict,
  recoverableConsumer,
} from '@reconplus/messaging/quarantine.js'

export const consumerName = 'recon.facts.v1'
/** @typedef {import('pg').PoolClient} Client */
/** @typedef {import('zod').infer<typeof movementEvent>|import('@reconplus/contracts/settlement.js').JournalFact} Fact */
/** @param {import('@reconplus/messaging/kafka.js').Delivery['message']} message @returns {import('@reconplus/messaging/quarantine.js').Inspected<Fact>} */
function inspect({ key, value }) {
  let paymentId = null,
    eventId = null
  try {
    const raw = JSON.parse(
      new TextDecoder('utf8', { fatal: true }).decode(value ?? undefined),
    )
    eventId = ref.safeParse(raw?.eventId).data ?? null
    paymentId = ref.safeParse(raw?.data?.paymentId).data ?? null
    const event =
      raw.producer === 'payments'
        ? movementEvent.parse(raw)
        : journalFact.parse(raw)
    if (
      key?.toString() !==
      (event.producer === 'ledger' ? event.data.businessKey : event.aggregateId)
    )
      throw new Error('Invalid route')
    return { event, paymentId, eventId, code: 'VALID' }
  } catch {
    return { event: null, paymentId, eventId, code: 'INVALID_PAYLOAD' }
  }
}
/** @param {Client} client @param {Fact} event */
async function apply(client, event) {
  await consumeIn(client, consumerName, event, async (c) => {
    if (event.producer === 'ledger') {
      const d = event.data
      const saved = await c.query(
        'INSERT INTO app.journal_facts(business_key,journal_id,source_id,fact) VALUES($1,$2,$3,$4) ON CONFLICT(business_key) DO NOTHING',
        [d.businessKey, d.journalId, d.sourceId, d],
      )
      if (!saved.rowCount) {
        const {
          rows: [old],
        } = await c.query(
          'SELECT fact FROM app.journal_facts WHERE business_key=$1',
          [d.businessKey],
        )
        if (!isDeepStrictEqual(old.fact, d)) throw new BusinessConflict()
      }
    } else if (event.type === 'Captured' || event.type === 'RefundSucceeded') {
      const d = event.data,
        kind = event.type === 'Captured' ? 'CAPTURE' : 'REFUND'
      const id = kind === 'CAPTURE' ? d.paymentId : d.refundId
      const saved = await c.query(
        `INSERT INTO app.movements(id,event_id,payment_id,gateway,business_date,provider_ref,kind,occurred_at,fact)
 VALUES($1,$2,$3,$4,coalesce($9::date,($5::timestamptz AT TIME ZONE 'Asia/Kolkata')::date),$6,$7,$5,$8)
 ON CONFLICT(id) DO NOTHING`,
        [
          id,
          event.eventId,
          d.paymentId,
          d.gateway,
          event.occurredAt,
          d.providerId,
          kind,
          d,
          guideDate(d.orderRef, process.env.SANDBOX_STORE === '1'),
        ],
      )
      if (!saved.rowCount) {
        const {
          rows: [old],
        } = await c.query('SELECT fact FROM app.movements WHERE id=$1', [id])
        if (!isDeepStrictEqual(old.fact, d)) throw new BusinessConflict()
      }
    }
  })
  return 'APPLIED'
}
export const { handleDelivery, recoveryRouter } = recoverableConsumer({
  owner: 'recon',
  consumerName,
  inspect,
  apply,
  progressOutcome: (event) =>
    event.type === 'AttemptCreated' || event.type === 'Pending'
      ? 'APPLIED'
      : null,
})
