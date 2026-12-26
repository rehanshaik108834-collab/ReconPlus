import { sourcePredicate, sourceValues } from './sources.js'
import { createHash, randomUUID } from 'node:crypto'
import { setImmediate as nextTurn } from 'node:timers/promises'
import { transaction } from '@reconplus/messaging/database.js'
import { feePaise, parsePaise } from '@reconplus/money/index.js'
import { ApiError } from '@reconplus/observability/index.js'
import { admission, summary, detail, position } from './contracts.js'
import { available } from './refunds.js'
import { paymentRecord } from './state.js'
import { queueCheckout } from './checkout.js'
import { outboxValues } from '@reconplus/messaging/delivery.js'

/** @typedef {import('pg').Pool} Pool */
/** @typedef {import('pg').PoolClient} Client */
/** @typedef {{merchant:string,key:string,correlationId:string}} Context */
/** @typedef {import('./contracts.js').Checkout} Checkout */
/** @typedef {import('./contracts.js').Retry} Retry */
/** @param {string} value */
const hash = (value) => createHash('sha256').update(value).digest('hex')

/** @typedef {{scope:string,keyHash:string,digest:string,lock:string}} Identity */
/** @typedef {{policy_id:string,fee_bps:number,tax_bps:number}} Policy */
/** @type {WeakMap<Pool, Map<string, ReturnType<typeof readMerchant>>>} */
const waitingCheckouts = new WeakMap()

/** @param {Pool} db @param {string|undefined} auth @param {boolean} checkout */
export async function authenticate(db, auth, checkout) {
  const match = /^Bearer ([a-f0-9]{64})$/.exec(auth ?? '')
  if (!match) throw new ApiError('UNAUTHORIZED')
  const credential = hash(match[1])
  if (!checkout) return readMerchant(db, credential, false)

  // Share one read for checkouts queued together, never an authorization result.
  // Remove the entry before SQL starts so a later request sees any revocation.
  const waiting = waitingCheckouts.get(db) ?? new Map()
  const pending = waiting.get(credential)
  if (pending) return pending
  const lookup = nextTurn().then(() => {
    waiting.delete(credential)
    return readMerchant(db, credential, true)
  })
  waiting.set(credential, lookup)
  waitingCheckouts.set(db, waiting)
  return lookup
}

/** @param {Pool} db @param {string} credential @param {boolean} checkout */
async function readMerchant(db, credential, checkout) {
  const {
    rows: [row],
  } = await db.query({
    name: 'authenticate-merchant',
    text: `SELECT id,CASE WHEN $2 THEN (
      SELECT jsonb_object_agg(p.gateway,to_jsonb(p)) FROM (
        SELECT DISTINCT ON (gateway) gateway,id AS policy_id,fee_bps,tax_bps
        FROM app.fee_policies WHERE effective_from<=now()
        ORDER BY gateway,effective_from DESC
      ) p
    ) END AS policies FROM app.merchants WHERE credential_hash=$1 AND enabled`,
    values: [credential, checkout],
  })
  if (!row) throw new ApiError('UNAUTHORIZED')
  return row
}

/** @param {{request_hash:string,response:unknown}} saved @param {string} digest */
function replay(saved, digest) {
  if (saved.request_hash !== digest) throw new ApiError('IDEMPOTENCY_CONFLICT')
  return admission.parse(saved.response)
}

/** @param {Client} client @param {string} merchant @param {string} orderId @param {Retry} input */
async function existingOrder(client, merchant, orderId, input) {
  const {
    rows: [order],
  } = await client.query(
    `SELECT o.amount_paise,o.currency,o.order_ref,o.status,p.id AS policy_id,p.fee_bps,p.tax_bps FROM app.orders o
    LEFT JOIN (SELECT id,fee_bps,tax_bps FROM app.fee_policies WHERE gateway=$3 AND effective_from<=now() ORDER BY effective_from DESC LIMIT 1) p ON true
    WHERE o.id=$1 AND o.merchant_id=$2 FOR UPDATE OF o`,
    [orderId, merchant, input.gateway],
  )
  if (!order) throw new ApiError('NOT_FOUND')
  const {
    rows: [last],
  } = await client.query(
    'SELECT id,status,attempt_no FROM app.attempts WHERE order_id=$1 ORDER BY attempt_no DESC LIMIT 1',
    [orderId],
  )
  if (
    order.status !== 'OPEN' ||
    last?.id !== input.priorPaymentId ||
    last.status !== 'FAILED'
  )
    throw new ApiError('CONFLICT')
  // A later callback can dispute a decline, even on an older attempt.
  const declines = await client.query(
    `SELECT review_reason,EXISTS(SELECT FROM app.failed_deliveries
      WHERE payment_id=a.id AND status<>'RESOLVED') AS blocked
     FROM app.attempts a WHERE order_id=$1 AND status='FAILED' FOR UPDATE OF a`,
    [orderId],
  )
  if (
    declines.rows.some(
      (attempt) => attempt.review_reason !== null || attempt.blocked,
    )
  )
    throw new ApiError('CONFLICT')
  return {
    orderId,
    amount: order.amount_paise,
    currency: order.currency,
    attemptNo: last.attempt_no + 1,
    orderRef: order.order_ref,
    policy: order,
  }
}

/** @param {Pool} db @param {Context} context @param {Checkout | (Retry & {orderId:string})} input
 * @param {Record<string,Policy>|null} policies */
export async function admit(
  db,
  { merchant, key, correlationId },
  input,
  policies,
) {
  const scope = 'orderId' in input ? 'retry:' + input.orderId : 'checkout'
  const digest = hash(JSON.stringify(input, Object.keys(input).sort()))
  const keyHash = hash(key)
  const lock = JSON.stringify([merchant, scope, keyHash])
  const identity = { scope, keyHash, digest, lock }
  if (!('orderId' in input)) {
    const policy = policies?.[input.gateway]
    if (!policy) {
      const {
        rows: [saved],
      } = await db.query(
        'SELECT request_hash,response FROM app.idempotency WHERE merchant_id=$1 AND scope=$2 AND key_hash=$3',
        [merchant, scope, keyHash],
      )
      if (saved) return replay(saved, digest)
      throw new ApiError('UNAVAILABLE')
    }
    return createAttempt(db, merchant, correlationId, input, identity, policy)
  }
  return transaction(db, async (client) => {
    await client.query('SELECT pg_advisory_xact_lock(hashtextextended($1,0))', [
      lock,
    ])
    const {
      rows: [saved],
    } = await client.query(
      'SELECT request_hash,response FROM app.idempotency WHERE merchant_id=$1 AND scope=$2 AND key_hash=$3',
      [merchant, scope, keyHash],
    )
    if (saved) return replay(saved, digest)
    const order = await existingOrder(client, merchant, input.orderId, input)
    return persistAttempt(
      client,
      merchant,
      correlationId,
      input.gateway,
      order,
      identity,
    )
  })
}

/** @param {Client|Pool} client @param {string} merchant @param {string} correlationId
 * @param {Checkout} input @param {{burstId:string}|Identity} origin @param {Policy} [snapshot] */
export async function createAttempt(
  client,
  merchant,
  correlationId,
  input,
  origin,
  snapshot,
) {
  const policy =
    snapshot ??
    (
      await client.query(
        'SELECT id AS policy_id,fee_bps,tax_bps FROM app.fee_policies WHERE gateway=$1 AND effective_from<=now() ORDER BY effective_from DESC LIMIT 1',
        [input.gateway],
      )
    ).rows[0]
  return persistAttempt(
    client,
    merchant,
    correlationId,
    input.gateway,
    {
      orderId: randomUUID(),
      amount: input.amountPaise,
      currency: input.currency,
      attemptNo: 1,
      orderRef: input.orderRef,
      policy,
    },
    origin,
  )
}

/** @param {Client|Pool} client @param {string} merchant @param {string} correlationId
 * @param {string} gateway @param {{orderId:string,amount:string,currency:string,attemptNo:number,orderRef:string,policy:Policy}} order
 * @param {{burstId:string}|Identity} origin */
async function persistAttempt(
  client,
  merchant,
  correlationId,
  gateway,
  order,
  origin,
) {
  const { orderId, amount, currency, attemptNo, orderRef, policy } = order
  if (!policy?.policy_id) throw new ApiError('UNAVAILABLE')
  const fee = feePaise(parsePaise(amount), policy.fee_bps)
  const tax = feePaise(fee, policy.tax_bps)
  const paymentId = randomUUID()
  const response = admission.parse({
    paymentId,
    orderId,
    status: 'CREATED',
    statusUrl: '/api/v1/payments/' + paymentId,
  })
  const occurredAt = new Date().toISOString()
  const first = paymentRecord(
    {
      order_id: orderId,
      merchant_id: merchant,
      order_ref: orderRef,
      gateway,
      provider_id: null,
      amount_paise: amount,
      currency,
      fee_policy_id: policy.policy_id,
      fee_bps: policy.fee_bps,
      tax_bps: policy.tax_bps,
      expected_fee: String(fee),
      expected_tax: String(tax),
      correlation_id: correlationId,
    },
    paymentId,
    'CREATED',
    1,
    randomUUID(),
    occurredAt,
    null,
  )
  const [, stream, , topic, , payload] = outboxValues(first)
  if (attemptNo === 1 && 'scope' in origin) {
    const result = await queueCheckout(client, merchant, {
      payload,
      stream,
      topic,
      identity: origin,
      response,
    })
    return admission.parse(result)
  }
  const {
    rows: [row],
  } = await client.query({
    name: 'admit-attempt',
    text: 'SELECT app.admit_attempt($1,$2,$3,$4,$5,$6,$7) AS response',
    values: [
      payload,
      stream,
      topic,
      attemptNo,
      'burstId' in origin ? origin.burstId : null,
      'scope' in origin ? origin : null,
      response,
    ],
  })
  return admission.parse(row.response)
}

const fields = `a.id AS "paymentId", a.order_id AS "orderId",o.order_ref AS "orderRef",
 a.gateway,o.amount_paise AS "amountPaise",o.currency,a.status,a.version,a.provider_id AS "providerId",
 a.review_reason AS "reviewReason", a.created_at AS "createdAt"`
const source = 'FROM app.attempts a JOIN app.orders o ON o.id=a.order_id'

/** @param {Pool} db @param {string} merchant @param {string} id */
export async function getPayment(db, merchant, id) {
  const {
    rows: [row],
  } = await db.query(
    `SELECT ${fields},a.refund_sequence::text AS "refundSequence",(SELECT json_agg(json_build_object(
 'from',from_state,'to',to_state,'eventId',event_id,'version',version,
 'occurredAt',to_char(occurred_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')) ORDER BY version)
 FROM app.state_history WHERE payment_id=a.id) AS history,
 (${available})::text AS "refundablePaise",
 (SELECT coalesce(json_agg(json_build_object('refundId',r.id,'refundRef',r.merchant_ref,
 'amountPaise',r.amount_paise::text,'status',r.status,'providerId',r.provider_id,'reviewReason',r.review_reason)
 ORDER BY r.created_at,r.id),'[]') FROM app.refunds r WHERE r.payment_id=a.id) AS refunds
 ${source} WHERE a.id=$1 AND o.merchant_id=$2`,
    [id, merchant],
  )
  if (!row) throw new ApiError('NOT_FOUND')
  return detail.parse({ ...row, createdAt: row.createdAt.toISOString() })
}

/** @param {Pool} db @param {string} merchant @param {import('./contracts.js').Filters} q */
export async function listPayments(db, merchant, q) {
  const limit = Number(q.limit)
  let cursor
  if (q.cursor !== undefined) {
    try {
      cursor = position.parse(
        JSON.parse(Buffer.from(q.cursor, 'base64url').toString()),
      )
    } catch (error) {
      if (error instanceof Error) throw new ApiError('INVALID')
      throw error
    }
  }
  const result = await db.query(
    `SELECT ${fields} ${source}
 WHERE o.merchant_id=$1 AND ($2::text IS NULL OR a.gateway=$2)
 AND ($3::text IS NULL OR a.status=$3 OR ($3='OPEN' AND a.status IN ('CREATED','PENDING'))) AND ($4::text IS NULL OR o.order_ref=$4)
 AND ($5::timestamptz IS NULL OR a.created_at>=$5) AND ($6::timestamptz IS NULL OR a.created_at<$6)
 AND ($7::timestamptz IS NULL OR (a.created_at,a.id)<($7,$8::uuid))
 AND ($10::text IS NULL OR o.order_ref=$10 OR a.provider_id=$10 OR a.id::text=lower($10))
 AND ${sourcePredicate(11)} ORDER BY a.created_at DESC,a.id DESC LIMIT $9`,
    [
      merchant,
      q.gateway,
      q.status,
      q.orderRef,
      q.from,
      q.to,
      cursor?.[0],
      cursor?.[1],
      limit + 1,
      q.search,
      ...sourceValues(q.sandboxScope),
    ],
  )
  const items = result.rows
    .slice(0, limit)
    .map((r) => summary.parse({ ...r, createdAt: r.createdAt.toISOString() }))
  const last = items.at(-1)
  const nextCursor =
    result.rows.length > limit && last
      ? Buffer.from(JSON.stringify([last.createdAt, last.paymentId])).toString(
          'base64url',
        )
      : null
  return { items, nextCursor }
}
