import { randomUUID } from 'node:crypto'
import { enqueue } from '@reconplus/messaging/delivery.js'
import { state } from './contracts.js'
import { paymentTopic } from '@reconplus/contracts/webhooks.js'

/** @typedef {import('./contracts.js').State} State */
/** @typedef {import('pg').PoolClient} Client */
const names = {
  CREATED: 'AttemptCreated',
  PENDING: 'Pending',
  FAILED: 'Failed',
  CAPTURED: 'Captured',
}

/** Serialize claims across different attempts, including the HTTP and callback paths.
 * Call with the attempt locked and its existing binding checked.
 * @param {Client} client @param {string} id @param {string} gateway @param {string} providerId */
export async function bindProvider(client, id, gateway, providerId) {
  await client.query('SELECT pg_advisory_xact_lock(hashtextextended($1,0))', [
    JSON.stringify([gateway, providerId]),
  ])
  const collision = await client.query(
    'SELECT 1 FROM app.attempts WHERE gateway=$1 AND provider_id=$2 AND id<>$3',
    [gateway, providerId, id],
  )
  if (collision.rowCount) return false
  const result = await client.query(
    'UPDATE app.attempts SET provider_id=$2,updated_at=clock_timestamp() WHERE id=$1 AND gateway=$3 AND (provider_id IS NULL OR provider_id=$2)',
    [id, providerId, gateway],
  )
  return result.rowCount === 1
}
/** @param {State|null} from @param {State} to */
export function allowed(from, to) {
  return (
    (from === null && to === 'CREATED') ||
    (from === 'CREATED' && to === 'PENDING') ||
    (from === 'PENDING' && (to === 'FAILED' || to === 'CAPTURED'))
  )
}

/** @param {Client} client @param {string} id @param {State} to @param {string|null} [causationId] */
export async function record(client, id, to, causationId = null) {
  const {
    rows: [row],
  } = await client.query({
    name: 'payment-transition-input',
    text: `SELECT a.*,o.merchant_id,o.order_ref,o.amount_paise,o.currency,p.fee_bps,p.tax_bps
 FROM app.attempts a JOIN app.orders o ON o.id=a.order_id
 JOIN app.fee_policies p ON p.id=a.fee_policy_id WHERE a.id=$1 FOR UPDATE OF a`,
    values: [id],
  })
  const from =
    to === 'CREATED' && row.status === 'CREATED' && row.version === 1
      ? null
      : state.parse(row.status)
  if (!allowed(from, to)) throw new Error('Illegal payment transition')
  const version = from ? row.version + 1 : 1
  if (from) {
    const updated = await client.query(
      `UPDATE app.attempts SET status=$2,version=$3,updated_at=clock_timestamp(),
       review_reason=CASE WHEN $2='PENDING' THEN review_reason ELSE NULL END
       WHERE id=$1 AND status=$4 AND version=$5`,
      [id, to, version, from, row.version],
    )
    if (updated.rowCount !== 1) throw new Error('Concurrent payment transition')
  }
  if (to === 'CAPTURED')
    await client.query("UPDATE app.orders SET status='PAID' WHERE id=$1", [
      row.order_id,
    ])
  const eventId = randomUUID()
  const occurredAt = new Date().toISOString()
  // Terminal evidence stops retries and polling in one write. Keep the lease
  // so a dispatcher still in flight can check its response for a conflict.
  if (to === 'FAILED' || to === 'CAPTURED')
    await client.query(
      `UPDATE app.dispatch_jobs SET completed_at=COALESCE(completed_at,now()),
       last_error=NULL,poll_after=NULL WHERE payment_id=$1`,
      [id],
    )
  await client.query(
    'INSERT INTO app.state_history(payment_id,version,from_state,to_state,event_id,occurred_at) VALUES ($1,$2,$3,$4,$5,$6)',
    [id, version, from, to, eventId, occurredAt],
  )
  await enqueue(
    client,
    paymentRecord(row, id, to, version, eventId, occurredAt, causationId),
  )
}

/** @param {{order_id:string,merchant_id:string,order_ref:string,gateway:string,provider_id:string|null,amount_paise:string,currency:string,fee_policy_id:string,fee_bps:number,tax_bps:number,expected_fee:string,expected_tax:string,correlation_id:string}} row
 * @param {string} id @param {State} to @param {number} version
 * @param {string} eventId @param {string} occurredAt @param {string|null} causationId
 * @returns {{topic:string,key:string,event:import('@reconplus/contracts/index.js').Event}} */
export function paymentRecord(
  row,
  id,
  to,
  version,
  eventId,
  occurredAt,
  causationId,
) {
  return {
    topic: paymentTopic,
    key: id,
    event: {
      eventId,
      type: names[to],
      schemaVersion: 1,
      producer: 'payments',
      aggregateType: 'attempt',
      aggregateId: id,
      sequence: version,
      occurredAt,
      correlationId: row.correlation_id,
      causationId,
      traceparent: null,
      data: {
        paymentId: id,
        orderId: row.order_id,
        merchantId: row.merchant_id,
        orderRef: row.order_ref,
        gateway: row.gateway,
        providerId: row.provider_id,
        amountPaise: row.amount_paise,
        currency: row.currency,
        status: to,
        feePolicyId: row.fee_policy_id,
        rates: {
          feeBps: row.fee_bps,
          taxBps: row.tax_bps,
          rounding: 'HALF_UP',
        },
        expectedFeePaise: row.expected_fee,
        expectedTaxPaise: row.expected_tax,
      },
    },
  }
}
