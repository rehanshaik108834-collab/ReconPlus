import { createHash, randomUUID } from 'node:crypto'
import { transaction } from '@reconplus/messaging/database.js'
import { enqueue } from '@reconplus/messaging/delivery.js'
import { paymentTopic } from '@reconplus/contracts/webhooks.js'
import { refundEvent, refundSteps } from '@reconplus/contracts/payments.js'
import { ApiError } from '@reconplus/observability/index.js'
import { refundAdmission, refundDetail } from './contracts.js'

/** @typedef {import('pg').PoolClient} Client */
/** @typedef {import('pg').Pool} Pool */
/** @typedef {import('@reconplus/contracts/payments.js').RefundEvent['data']['status']} Status */

export const available = `CASE WHEN a.status='CAPTURED' AND a.review_reason IS NULL AND o.status='PAID'
 AND NOT EXISTS(SELECT FROM app.refunds WHERE payment_id=a.id AND review_reason='PROVIDER_CONFLICT')
 AND NOT EXISTS(SELECT FROM app.failed_deliveries f WHERE f.status<>'RESOLVED' AND
 (f.payment_id=a.id OR f.payment_id IN (SELECT id FROM app.refunds WHERE payment_id=a.id)))
 THEN o.amount_paise-(SELECT coalesce(sum(amount_paise),0) FROM app.refunds
 WHERE payment_id=a.id AND status<>'FAILED') ELSE 0 END`

/** Caller holds the refund lock. Increment the parent stream sequence without changing its payment version.
 * @param {Client} client @param {string} id @param {Status} status @param {string|null} [cause] */
export async function transitionRefund(client, id, status, cause = null) {
  const { name, version, from } = refundSteps[status]
  if (from) {
    const changed = await client.query(
      `UPDATE app.refunds SET status=$2,version=$3,review_reason=NULL WHERE id=$1 AND status=$4`,
      [id, status, version, from],
    )
    if (!changed.rowCount) throw new Error('Invalid refund transition')
  }
  const {
    rows: [r],
  } = await client.query(
    `UPDATE app.attempts a SET refund_sequence=refund_sequence+1
 FROM app.refunds r,app.orders o WHERE r.id=$1 AND r.payment_id=a.id AND a.order_id=o.id
 RETURNING r.*,a.order_id,a.provider_id AS charge_id,a.refund_sequence,o.merchant_id,o.order_ref,o.currency`,
    [id],
  )
  const eventId = randomUUID(),
    occurredAt = new Date().toISOString()
  await client.query(
    `INSERT INTO app.refund_history(refund_id,version,from_state,to_state,event_id,occurred_at)
 VALUES($1,$2,$3,$4,$5,$6)`,
    [id, version, from, status, eventId, occurredAt],
  )
  const event = refundEvent.parse({
    eventId,
    occurredAt,
    schemaVersion: 1,
    type: name,
    producer: 'payments',
    aggregateType: 'attempt',
    aggregateId: r.payment_id,
    sequence: Number(r.refund_sequence),
    correlationId: r.correlation_id,
    causationId: cause,
    traceparent: null,
    data: {
      paymentId: r.payment_id,
      orderId: r.order_id,
      orderRef: r.order_ref,
      merchantId: r.merchant_id,
      refundId: id,
      refundRef: r.merchant_ref,
      refundVersion: version,
      gateway: r.gateway,
      chargeProviderId: r.charge_id,
      providerId: r.provider_id,
      amountPaise: r.amount_paise,
      currency: r.currency,
      status,
      signedGrossPaise: status === 'SUCCEEDED' ? '-' + r.amount_paise : '0',
    },
  })
  await enqueue(client, { topic: paymentTopic, key: r.payment_id, event })
}

/** @param {Pool} db @param {{merchant:string,key:string,correlationId:string,etag?:string}} context @param {string} paymentId
 * @param {import('zod').infer<typeof import('./contracts.js').refundInput>} input */
export function requestRefund(
  db,
  { merchant, key, correlationId, etag },
  paymentId,
  input,
) {
  const hash = createHash('sha256').update(key).digest('hex')
  return transaction(db, async (client) => {
    const lock = await client.query(
      `SELECT a.id,a.version,a.refund_sequence FROM app.attempts a JOIN app.orders o ON a.order_id=o.id
 WHERE a.id=$1 AND o.merchant_id=$2 FOR UPDATE OF a`,
      [paymentId, merchant],
    )
    if (!lock.rowCount) throw new ApiError('NOT_FOUND')
    const {
      rows: [saved],
    } = await client.query(
      'SELECT * FROM app.refunds WHERE payment_id=$1 AND key_hash=$2',
      [paymentId, hash],
    )
    const refundId = saved?.id ?? randomUUID()
    if (saved) {
      if (
        saved.merchant_ref !== input.refundRef ||
        saved.amount_paise !== input.amountPaise ||
        saved.reason !== input.reason
      )
        throw new ApiError('IDEMPOTENCY_CONFLICT')
    } else {
      const parent = lock.rows[0]
      if (
        etag !== undefined &&
        etag !== '"' + parent.version + '-' + parent.refund_sequence + '"'
      )
        throw new ApiError('STALE')
      const inserted = await client.query(
        `INSERT INTO app.refunds(id,payment_id,gateway,merchant_ref,key_hash,correlation_id,amount_paise,reason)
 SELECT $1,a.id,a.gateway,$3,$4,$5,$6,$7 FROM app.attempts a JOIN app.orders o ON o.id=a.order_id
 WHERE a.id=$2 AND (${available}) >= $6::bigint`,
        [
          refundId,
          paymentId,
          input.refundRef,
          hash,
          correlationId,
          input.amountPaise,
          input.reason,
        ],
      )
      if (!inserted.rowCount) throw new ApiError('CONFLICT')
      await transitionRefund(client, refundId, 'REQUESTED')
    }
    return refundAdmission.parse({
      refundId,
      status: 'REQUESTED',
      statusUrl: '/api/v1/refunds/' + refundId,
    })
  })
}

/** @param {Pool} db @param {string} merchant @param {string} id */
export async function getRefund(db, merchant, id) {
  const {
    rows: [row],
  } = await db.query(
    `SELECT r.id AS "refundId",r.payment_id AS "paymentId",r.merchant_ref AS "refundRef",
 r.status,r.amount_paise AS "amountPaise",o.currency,r.reason,r.gateway,r.review_reason AS "reviewReason",r.provider_id AS "providerId",
 (SELECT json_agg(json_build_object('version',version,'from',from_state,'to',to_state,'eventId',event_id,
 'occurredAt',to_char(occurred_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')) ORDER BY version)
 FROM app.refund_history WHERE refund_id=r.id) AS history
 FROM app.refunds r JOIN app.attempts a ON a.id=r.payment_id JOIN app.orders o ON o.id=a.order_id
 WHERE r.id=$1 AND o.merchant_id=$2`,
    [id, merchant],
  )
  if (!row) throw new ApiError('NOT_FOUND')
  return refundDetail.parse(row)
}

/** @param {Client} client @param {string} id */
export async function flagRefund(client, id) {
  await client.query(
    "UPDATE app.refunds SET review_reason='PROVIDER_CONFLICT' WHERE id=$1",
    [id],
  )
}

/** Signed callback, lookup and synchronous response share one locked comparison.
 * @param {Client} client @param {import('zod').infer<typeof import('@reconplus/contracts/webhooks.js').refundWebhook> | import('zod').infer<typeof import('@reconplus/contracts/provider.js').refundOperation>} input
 * @param {string|null} cause @param {boolean} [initial] */
export async function observeRefund(client, input, cause, initial = false) {
  const id = input.requestRef
  const {
    rows: [r],
  } = await client.query(
    `SELECT r.*,a.provider_id AS charge_id FROM app.refunds r
 JOIN app.attempts a ON a.id=r.payment_id WHERE r.id=$1 FOR UPDATE OF r`,
    [id],
  )
  if (!r) return 'UNKNOWN_REFERENCE'
  const status =
    'kind' in input
      ? input.kind === 'REFUND_SUCCEEDED'
        ? 'SUCCEEDED'
        : input.kind === 'REFUND_FAILED'
          ? 'FAILED'
          : 'PENDING'
      : input.status
  if (r.review_reason === 'PROVIDER_CONFLICT') return 'REVIEW_REQUIRED'
  if (
    r.status === 'REQUESTED' ||
    r.gateway !== input.gateway ||
    input.currency !== 'INR' ||
    r.amount_paise !== input.amountPaise ||
    input.chargeProviderId !== r.charge_id ||
    input.providerId === r.charge_id ||
    (r.provider_id && r.provider_id !== input.providerId)
  ) {
    await flagRefund(client, id)
    return 'EVIDENCE_CONFLICT'
  }
  if (status === 'PENDING') return 'NO_CHANGE'
  if (r.status === status) return 'ALREADY_APPLIED'
  if (r.status !== 'PENDING' || (r.evidence && r.evidence.status !== status)) {
    await flagRefund(client, id)
    return 'TERMINAL_CONFLICT'
  }
  await client.query('SELECT pg_advisory_xact_lock(hashtextextended($1,0))', [
    JSON.stringify(['refund', r.gateway, input.providerId]),
  ])
  const collision = await client.query(
    'SELECT FROM app.refunds WHERE gateway=$1 AND provider_id=$2 AND id<>$3',
    [r.gateway, input.providerId, id],
  )
  if (collision.rowCount) {
    await flagRefund(client, id)
    return 'PROVIDER_ID_REUSED'
  }
  await client.query(
    'UPDATE app.refunds SET provider_id=$2,evidence=$3,review_reason=NULL WHERE id=$1',
    [
      id,
      input.providerId,
      {
        status,
        source: cause ? 'CALLBACK' : initial ? 'POST' : 'LOOKUP',
        observation: input,
      },
    ],
  )
  if (initial && status === 'SUCCEEDED') return 'NO_CHANGE'
  await transitionRefund(client, id, status, cause)
  return 'APPLIED'
}
