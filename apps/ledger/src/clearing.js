import { randomUUID, createHash } from 'node:crypto'
import { clearing } from '@reconplus/contracts/settlement.js'
import { ledgerTopic } from '@reconplus/contracts/payments.js'
import { ref } from '@reconplus/contracts/provider.js'
import {
  BusinessConflict,
  recoverableConsumer,
} from '@reconplus/messaging/quarantine.js'
import { consumeIn, enqueue } from '@reconplus/messaging/delivery.js'

const consumerName = 'ledger.clearing.v1'
/** @typedef {import('@reconplus/contracts/settlement.js').Clearing} Clearing */
/** @param {import('@reconplus/messaging/kafka.js').Delivery['message']} message @returns {import('@reconplus/messaging/quarantine.js').Inspected<Clearing>} */
function inspect({ key, value }) {
  const paymentId = ref.safeParse(key?.toString()).data ?? null
  try {
    const event = clearing.parse(
      JSON.parse(
        new TextDecoder('utf8', { fatal: true }).decode(value ?? undefined),
      ),
    )
    if (event.aggregateId !== paymentId) throw new Error('Invalid key')
    return { event, paymentId, eventId: event.eventId, code: 'VALID' }
  } catch {
    return { event: null, paymentId, eventId: null, code: 'INVALID_PAYLOAD' }
  }
}
/** @param {Clearing} event */
export function clearingJournal(event) {
  const receipt = event.type === 'BankCreditObserved'
  const kind = receipt ? 'RECEIPT' : 'ALLOCATION'
  const businessKey =
    kind + ':' + (receipt ? event.data.bankId : event.data.movementId)
  const change = BigInt(
    receipt ? event.data.signedAmountPaise : event.data.signedNetPaise,
  )
  const amountPaise = String(change < 0n ? -change : change)
  const lines = [
    {
      accountId: receipt ? 'BANK' : 'UNALLOCATED',
      side: change > 0n ? 'DEBIT' : 'CREDIT',
      amountPaise,
    },
    {
      accountId: receipt ? 'UNALLOCATED' : 'RECEIVABLE:' + event.data.gateway,
      side: change > 0n ? 'CREDIT' : 'DEBIT',
      amountPaise,
    },
  ]
  const fingerprint = createHash('sha256')
    .update(
      JSON.stringify([
        businessKey,
        Object.entries(event.data).sort(([a], [b]) =>
          a < b ? -1 : a > b ? 1 : 0,
        ),
        lines,
      ]),
    )
    .digest('hex')
  return { kind, businessKey, amountPaise, lines, fingerprint }
}
/** @param {import('pg').PoolClient} c @param {Clearing} event */
export async function apply(c, event) {
  let outcome = 'REPLAY'
  await consumeIn(c, consumerName, event, async () => {
    const { kind, businessKey, lines, fingerprint, amountPaise } =
      clearingJournal(event)
    const {
      rows: [prior],
    } = await c.query(
      'SELECT fingerprint FROM app.journals WHERE business_key=$1',
      [businessKey],
    )
    if (prior) {
      if (fingerprint !== prior.fingerprint) throw new BusinessConflict()
      outcome = 'ALREADY_APPLIED'
      return
    }
    const id = randomUUID()
    const a = event.type === 'AllocationApproved' ? event.data : null
    const effectiveAt =
      event.type === 'BankCreditObserved'
        ? event.data.bookedAt
        : event.occurredAt
    const providerId =
      event.type === 'BankCreditObserved'
        ? event.data.bankTxRef
        : event.data.providerId
    const {
      rows: [header],
    } = await c.query(
      `INSERT INTO app.journals(id,business_key,fingerprint,kind,consumer,source_id,
 payment_id,gateway,provider_id,effective_at,bank_id,payout_id,movement_id)
 VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13) RETURNING recorded_at`,
      [
        id,
        businessKey,
        fingerprint,
        kind,
        consumerName,
        event.eventId,
        a?.paymentId,
        a?.gateway,
        providerId,
        effectiveAt,
        event.data.bankId,
        a?.payoutId,
        a?.movementId,
      ],
    )
    await c.query(
      `INSERT INTO app.postings(journal_id,line_no,account_id,side,amount)
 SELECT $1,n,item->>'accountId',item->>'side',(item->>'amountPaise')::bigint FROM jsonb_array_elements($2::jsonb) WITH ORDINALITY t(item,n)`,
      [id, JSON.stringify(lines)],
    )
    await c.query('UPDATE app.journals SET sealed=true WHERE id=$1', [id])
    await c.query('SET CONSTRAINTS app.balanced_clearing IMMEDIATE')
    const recordedAt = header.recorded_at.toISOString()
    await enqueue(c, {
      topic: ledgerTopic,
      key: businessKey,
      event: {
        eventId: randomUUID(),
        type: 'JournalPosted',
        producer: 'ledger',
        schemaVersion: 1,
        aggregateType: 'journal',
        aggregateId: id,
        sequence: 1,
        correlationId: event.correlationId,
        causationId: event.eventId,
        traceparent: event.traceparent,
        occurredAt: recordedAt,
        data: {
          ...event.data,
          kind,
          providerId,
          businessKey,
          journalId: id,
          sourceId: event.eventId,
          effectiveAt,
          recordedAt,
          lines,
          debitPaise: amountPaise,
          creditPaise: amountPaise,
        },
      },
    })
    outcome = 'APPLIED'
  })
  return outcome
}
export const { handleDelivery, recoveryRouter } = recoverableConsumer({
  owner: 'ledger',
  consumerName,
  inspect,
  apply,
})
