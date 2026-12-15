import { recoverableConsumer } from '@reconplus/messaging/quarantine.js'
export { dlqTopic, failureKind } from '@reconplus/messaging/quarantine.js'
import { ref } from '@reconplus/contracts/provider.js'
import {
  applyCallback,
  validateCallback,
  consumerName,
} from './observations.js'

/** @typedef {import('@reconplus/messaging/kafka.js').Delivery} Delivery */
/** @typedef {ReturnType<typeof validateCallback>} Callback */
/** @typedef {{paymentId:string|null,eventId:string|null,code:string,event:Callback|null}} Input */

/** @param {Delivery['message']} message @returns {Input} */
export function inspect({ value, key }) {
  const route = key?.toString() ?? ''
  const routedId = /^(MOCK_RAZORPAY|MOCK_STRIPE):[^:]+$/.test(route)
    ? ref.safeParse(route.split(':')[1]).data
    : null
  /** @type {Input} */
  const input = {
    paymentId: routedId ?? null,
    eventId: null,
    code: 'INVALID_PAYLOAD',
    event: null,
  }
  if (!value) return input
  try {
    const raw = JSON.parse(
      new TextDecoder('utf8', { fatal: true }).decode(value),
    )
    input.eventId = ref.safeParse(raw?.eventId).data ?? null
    input.paymentId =
      ref.safeParse(raw?.data?.requestRef).data ?? input.paymentId
    const event = validateCallback(raw)
    if (route !== event.data.gateway + ':' + event.data.requestRef)
      return { ...input, code: 'INVALID_ROUTE' }
    return { ...input, event, code: 'VALID' }
  } catch {
    return input
  }
}

/** @param {import('pg').PoolClient} client @param {Callback} event */
async function holdFirst(client, event) {
  if (!['CAPTURED', 'FAILED'].includes(event.data.kind)) return false
  const result = await client.query(
    `SELECT 1 FROM app.attempts a JOIN app.demo_bursts b ON b.id=a.burst_id
  JOIN app.orders o ON o.id=a.order_id WHERE a.id=$1 AND b.hold_first
  AND o.order_ref='BURST-'||b.id::text||'-001' AND a.status='PENDING'
  AND NOT EXISTS (SELECT FROM app.failed_deliveries WHERE payment_id=a.id AND code='SIMULATED_HOLD')`,
    [event.data.requestRef],
  )
  return Boolean(result.rowCount)
}
export const { handleDelivery, recoveryRouter } = recoverableConsumer({
  owner: 'payments',
  consumerName,
  inspect,
  apply: applyCallback,
  holdLive:
    process.env.NODE_ENV === 'development' &&
    process.env.DEMO_CONTROLS === 'true'
      ? holdFirst
      : undefined,
})
