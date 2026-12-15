import { createHash, randomUUID } from 'node:crypto'
import { consumeIn, enqueue } from '@reconplus/messaging/delivery.js'
import {
  BusinessConflict,
  recoverableConsumer,
} from '@reconplus/messaging/quarantine.js'
import {
  movementEvent,
  ledgerTopic,
  snapshot,
} from '@reconplus/contracts/payments.js'
import { ref } from '@reconplus/contracts/provider.js'

export const consumerName = 'ledger.payments.v1'
/** @typedef {import('pg').PoolClient} Client */
/** @typedef {import('@reconplus/contracts/payments.js').RefundEvent} Refund */
/** @typedef {import('@reconplus/contracts/payments.js').PaymentEvent|Refund} Payment */
/** @typedef {import('@reconplus/messaging/kafka.js').Delivery} Delivery */
/** @typedef {{accountId:string,side:'DEBIT'|'CREDIT',amountPaise:string}} Line */

/** @param {Delivery['message']} message @returns {import('@reconplus/messaging/quarantine.js').Inspected<Payment>} */
export function inspect({ value, key }) {
  const route = key?.toString()
  let paymentId = ref.safeParse(route).data ?? null,
    eventId = null
  try {
    if (!value) throw new Error('Missing payment')
    const raw = JSON.parse(
      new TextDecoder('utf8', { fatal: true }).decode(value),
    )
    paymentId = ref.safeParse(raw?.data?.paymentId).data ?? paymentId
    eventId = ref.safeParse(raw?.eventId).data ?? null
    const event = movementEvent.parse(raw)
    if (event.aggregateId !== route)
      return { paymentId, eventId, event: null, code: 'INVALID_ROUTE' }
    return { paymentId, eventId, event, code: 'VALID' }
  } catch {
    return { paymentId, eventId, event: null, code: 'INVALID_PAYLOAD' }
  }
}

/** @param {Payment} event @returns {event is Refund} */
function isRefund(event) {
  return event.type.startsWith('Refund')
}

/** @param {Payment} event */
export function journalsFor(event) {
  if (isRefund(event)) {
    if (event.type !== 'RefundSucceeded') return []
    const d = event.data
    const businessKey = 'REFUND:' + d.refundId
    /** @type {Line[]} */
    const lines = [
      { accountId: 'SALES_RETURNS', side: 'DEBIT', amountPaise: d.amountPaise },
      {
        accountId: 'RECEIVABLE:' + d.gateway,
        side: 'CREDIT',
        amountPaise: d.amountPaise,
      },
    ]
    const fingerprint = createHash('sha256')
      .update(
        JSON.stringify([
          businessKey,
          d.refundRef,
          d.paymentId,
          d.orderId,
          d.orderRef,
          d.merchantId,
          d.chargeProviderId,
          d.gateway,
          d.providerId,
          d.currency,
          lines,
        ]),
      )
      .digest('hex')
    return [{ businessKey, fingerprint, kind: 'REFUND', lines }]
  }
  if (event.type !== 'Captured') return []
  const d = event.data
  const receivable = 'RECEIVABLE:' + d.gateway
  /** @param {string} kind @param {Line[]} lines */
  function journal(kind, lines) {
    const businessKey = kind + ':' + d.paymentId
    const fingerprint = createHash('sha256')
      .update(
        JSON.stringify([
          businessKey,
          d.orderId,
          d.orderRef,
          d.merchantId,
          d.gateway,
          d.providerId,
          d.currency,
          d.amountPaise,
          d.feePolicyId,
          snapshot(d),
          d.expectedFeePaise,
          d.expectedTaxPaise,
          lines,
        ]),
      )
      .digest('hex')
    return { businessKey, fingerprint, kind, lines }
  }
  const journals = [
    journal('CAPTURE', [
      { accountId: receivable, side: 'DEBIT', amountPaise: d.amountPaise },
      { accountId: 'SALES', side: 'CREDIT', amountPaise: d.amountPaise },
    ]),
  ]
  const total = BigInt(d.expectedFeePaise) + BigInt(d.expectedTaxPaise)
  if (total > 0n) {
    /** @type {Line[]} */
    const lines = []
    if (d.expectedFeePaise !== '0')
      lines.push({
        accountId: 'PROCESSING_FEE',
        side: 'DEBIT',
        amountPaise: d.expectedFeePaise,
      })
    if (d.expectedTaxPaise !== '0')
      lines.push({
        accountId: 'FEE_TAX',
        side: 'DEBIT',
        amountPaise: d.expectedTaxPaise,
      })
    lines.push({
      accountId: receivable,
      side: 'CREDIT',
      amountPaise: String(total),
    })
    journals.push(journal('CHARGES', lines))
  }
  return journals
}

/** @param {Client} client @param {Payment} event @param {ReturnType<typeof journalsFor>[number]} journal */
async function write(client, event, { businessKey, fingerprint, kind, lines }) {
  const id = randomUUID()
  const d = event.data
  let reversalOf = null
  if (kind === 'REFUND') {
    const {
      rows: [original],
    } = await client.query(
      `SELECT id FROM app.journals WHERE kind='CAPTURE'
      AND sealed AND payment_id=$1 AND gateway=$2 AND provider_id=$3`,
      [d.paymentId, d.gateway, d.chargeProviderId],
    )
    if (!original) throw new BusinessConflict('Missing original capture')
    reversalOf = original.id
  }
  const {
    rows: [header],
  } = await client.query({
    name: 'post-payment-journal',
    text: 'SELECT app.post_payment_journal($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12) AS recorded_at',
    values: [
      id,
      businessKey,
      fingerprint,
      kind,
      event.eventId,
      d.paymentId,
      d.gateway,
      d.providerId,
      event.occurredAt,
      isRefund(event) ? event.data.refundId : null,
      reversalOf,
      JSON.stringify(lines),
    ],
  })
  const totals = { DEBIT: 0n, CREDIT: 0n }
  for (const line of lines) totals[line.side] += BigInt(line.amountPaise)
  const recordedAt = header.recorded_at.toISOString()
  await enqueue(client, {
    topic: ledgerTopic,
    key: businessKey,
    event: {
      eventId: randomUUID(),
      type: 'JournalPosted',
      schemaVersion: 1,
      producer: 'ledger',
      aggregateType: 'journal',
      aggregateId: id,
      sequence: 1,
      occurredAt: recordedAt,
      correlationId: event.correlationId,
      causationId: event.eventId,
      traceparent: event.traceparent,
      data: {
        journalId: id,
        ...(isRefund(event)
          ? {
              refundId: event.data.refundId,
              reversalOf,
              chargeProviderId: event.data.chargeProviderId,
            }
          : {}),
        businessKey,
        kind,
        sourceId: event.eventId,
        paymentId: d.paymentId,
        orderId: d.orderId,
        providerId: d.providerId,
        gateway: d.gateway,
        currency: d.currency,
        effectiveAt: event.occurredAt,
        recordedAt,
        debitPaise: String(totals.DEBIT),
        creditPaise: String(totals.CREDIT),
        lines,
      },
    },
  })
}

/** @param {Client} client @param {Payment} event */
export async function apply(client, event) {
  const d = event.data
  let result = 'REPLAY'
  await consumeIn(client, consumerName, event, async () => {
    const journals = journalsFor(event)
    if (!journals.length) {
      result = 'NO_CHANGE'
      return
    }
    // The consumer serializes by attempt. Also serialize claims for a provider movement.
    await client.query('SELECT pg_advisory_xact_lock(hashtextextended($1,0))', [
      JSON.stringify([d.gateway, d.providerId]),
    ])
    const existing = await client.query(
      isRefund(event)
        ? "SELECT business_key,fingerprint FROM app.journals WHERE consumer='ledger.payments.v1' AND (refund_id=$1 OR (gateway=$2 AND provider_id=$3))"
        : "SELECT business_key,fingerprint FROM app.journals WHERE consumer='ledger.payments.v1' AND ((payment_id=$1 AND kind<>'REFUND') OR (gateway=$2 AND provider_id=$3))",
      [
        isRefund(event) ? event.data.refundId : d.paymentId,
        d.gateway,
        d.providerId,
      ],
    )
    if (existing.rowCount) {
      if (
        existing.rowCount !== journals.length ||
        !journals.every((j) =>
          existing.rows.some(
            (row) =>
              row.business_key === j.businessKey &&
              row.fingerprint === j.fingerprint,
          ),
        )
      )
        throw new BusinessConflict('Movement changed')
      result = 'ALREADY_APPLIED'
      return
    }
    for (const journal of journals) await write(client, event, journal)
    // Check inside the delivery savepoint so a rejected journal can be quarantined.
    await client.query(
      'SET CONSTRAINTS app.balanced_journal,app.balanced_refund IMMEDIATE',
    )
    result = 'APPLIED'
  })
  return result
}
export const { handleDelivery, recoveryRouter } = recoverableConsumer({
  owner: 'ledger',
  consumerName,
  inspect,
  apply,
  progressOutcome: (event) =>
    event.type === 'AttemptCreated' || event.type === 'Pending'
      ? 'NO_CHANGE'
      : null,
})
