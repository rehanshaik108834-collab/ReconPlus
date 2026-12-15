import { observeRefund } from './refunds.js'
import { consumeIn } from '@reconplus/messaging/delivery.js'
import { verified } from '@reconplus/contracts/webhooks.js'
import { providerResult } from '@reconplus/contracts/provider.js'
import { bindProvider, record } from './state.js'

/** @typedef {Omit<import('zod').infer<typeof import('@reconplus/contracts/webhooks.js').chargeWebhook>,'eventId'>} Callback */
/** @typedef {import('pg').PoolClient} Client */
/** @typedef {{status:string,provider_id:string|null,gateway:string,amount_paise:string,currency:string,provider_status:string|null,review_reason:string|null}} Attempt */

/** @param {Attempt|undefined} row @param {Callback} callback */
export function classify(row, callback) {
  if (!row) return 'UNKNOWN_REFERENCE'
  if (
    row.gateway !== callback.gateway ||
    row.amount_paise !== callback.amountPaise ||
    row.currency !== callback.currency ||
    (row.provider_id !== null && row.provider_id !== callback.providerId)
  )
    return 'EVIDENCE_CONFLICT'
  if (callback.kind === 'PENDING') return 'NO_CHANGE'
  if (row.status === callback.kind) return 'ALREADY_APPLIED'
  if (row.status === 'CREATED') return 'BEFORE_DISPATCH'
  if (
    row.status !== 'PENDING' ||
    (row.provider_status && row.provider_status !== callback.kind)
  )
    return 'TERMINAL_CONFLICT'
  if (row.review_reason === 'PROVIDER_CONFLICT') return 'REVIEW_REQUIRED'
  return 'APPLIED'
}

/** @param {Client} client @param {Callback} callback @param {string} cause */
export async function observe(client, callback, cause) {
  const id = callback.requestRef
  // Keep the same lock order as the dispatcher. A callback may win the HTTP race.
  const {
    rows: [job],
  } = await client.query(
    "SELECT evidence->>'status' AS provider_status FROM app.dispatch_jobs WHERE payment_id=$1 FOR UPDATE",
    [id],
  )
  const {
    rows: [attempt],
  } = await client.query(
    `SELECT a.status,a.gateway,a.provider_id,a.review_reason,o.amount_paise,o.currency
 FROM app.attempts a JOIN app.orders o ON o.id=a.order_id WHERE a.id=$1 FOR UPDATE OF a`,
    [id],
  )
  const verdict = classify(attempt && { ...attempt, ...job }, callback)
  if (!attempt || verdict === 'ALREADY_APPLIED' || verdict === 'NO_CHANGE')
    return verdict
  if (verdict === 'APPLIED' && callback.kind !== 'PENDING') {
    // classify checked the gateway and reference on the locked attempt.
    // The unique provider binding is already fenced if dispatch won the race.
    if (
      attempt.provider_id === callback.providerId ||
      (await bindProvider(client, id, callback.gateway, callback.providerId))
    ) {
      await record(client, id, callback.kind, cause)
      return verdict
    }
  }
  await client.query(
    "UPDATE app.attempts SET review_reason='PROVIDER_CONFLICT', updated_at=clock_timestamp() WHERE id=$1",
    [id],
  )
  return verdict === 'APPLIED' ? 'PROVIDER_ID_REUSED' : verdict
}

export const consumerName = 'payments.webhooks.v1'

/** @param {unknown} input */
export function validateCallback(input) {
  const event = verified.parse(input)
  const { data } = event
  if (
    event.producer !== 'webhook-intake' ||
    event.aggregateType !== 'receipt' ||
    event.aggregateId !== data.receiptId ||
    event.sequence !== 1 ||
    event.eventId !== data.receiptId ||
    event.causationId !== data.eventId
  )
    throw new Error('Invalid receipt identity')
  return event
}

/** @param {Client} client @param {ReturnType<typeof validateCallback>} event */
export async function applyCallback(client, event) {
  const { data } = event
  let outcome = 'REPLAY'
  await consumeIn(client, consumerName, event, async (client) => {
    outcome =
      'chargeProviderId' in data
        ? await observeRefund(client, data, event.eventId)
        : await observe(client, data, event.eventId)
    await client.query(
      `INSERT INTO app.gateway_observations(receipt_id,request_ref,gateway,provider_event_id,verdict)
 VALUES($1,$2,$3,$4,$5)`,
      [data.receiptId, data.requestRef, data.gateway, data.eventId, outcome],
    )
  })
  return outcome
}

/** Check the simulator outside row locks. Never overwrite a terminal result.
 * @param {string} token @param {string} requestRef */
export async function checkConflict(token, requestRef) {
  const response = await fetch(
    'http://chaos-gateway:4005/internal/v1/operations/' + requestRef,
    {
      headers: { authorization: 'Bearer ' + token },
      redirect: 'error',
      signal: AbortSignal.timeout(5000),
    },
  )
  if (!response.ok) {
    await response.body?.cancel()
    return 'LOOKUP_UNAVAILABLE'
  }
  const result = providerResult.parse(await response.json())
  return result.requestRef === requestRef ? result.status : 'LOOKUP_CONFLICT'
}
