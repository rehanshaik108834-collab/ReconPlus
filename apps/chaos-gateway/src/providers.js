import { createHash, randomUUID } from 'node:crypto'

/** @typedef {import('./contracts.js').Charge} Charge */
/** @typedef {import('./contracts.js').Rules} Rules */
/** @typedef {{method:'UPI'|'CARD',prefix:string,keyId:string}} Adapter */
/** @type {Record<Charge['gateway'],Adapter>} */
export const adapters = {
  MOCK_RAZORPAY: { method: 'UPI', prefix: 'pay_', keyId: 'gateway_upi' },
  MOCK_STRIPE: { method: 'CARD', prefix: 'pi_', keyId: 'gateway_card' },
}

/** Fault selection is independent of arrival order and random provider IDs.
 * @param {Charge} input @param {Rules} rules */
export function simulate(input, rules) {
  // A repeat run needs new order IDs but the same draws for each position.
  const draw = input.scenarioId
    ? input.orderRef.replace(/^BURST-[0-9a-f-]{36}-([0-9]{3})$/, 'BURST-$1')
    : input.orderRef
  const hash = createHash('sha256')
    .update(JSON.stringify([rules.seed, input.gateway, draw]))
    .digest()
  const failed = hash.readUInt32BE(0) % 10000 < rules.failureBps
  const drop = hash.readUInt32BE(4) % 10000 < rules.dropBps
  const status = failed ? 'FAILED' : 'CAPTURED'
  const providerId =
    adapters[input.gateway].prefix + randomUUID().replaceAll('-', '')
  const eventId = randomUUID()
  const deliveries = Array.from(
    { length: drop ? 1 : rules.duplicateCount + 1 },
    (_, copy) => ({
      eventId,
      copy,
      kind: status,
      delay: rules.delayMs,
      state: drop ? 'DROPPED' : 'QUEUED',
    }),
  )
  if (!drop && rules.outOfOrder)
    deliveries.push({
      eventId: randomUUID(),
      copy: 0,
      kind: 'PENDING',
      delay: rules.delayMs + 100,
      state: 'QUEUED',
    })
  return { status, providerId, deliveries }
}
