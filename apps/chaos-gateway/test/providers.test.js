import { test, expect } from 'vitest'
import { charge, scenario, gatewaySpec } from '../src/contracts.js'
import { simulate } from '../src/providers.js'
const request = charge.parse({
  requestRef: crypto.randomUUID(),
  gateway: 'MOCK_RAZORPAY',
  orderRef: 'order-1',
  amountPaise: '120000',
  currency: 'INR',
})
test('rejects unsafe values and undeclared inputs', () => {
  for (const value of [0, '-1', '1.0', '00', '9223372036854775808'])
    expect(charge.safeParse({ ...request, amountPaise: value }).success).toBe(
      false,
    )
  for (const extra of [
    { currency: 'USD' },
    { gateway: 'OTHER' },
    { callbackUrl: 'http://other' },
    { requestRef: 'x' },
  ])
    expect(charge.safeParse({ ...request, ...extra }).success).toBe(false)
  for (const extra of [
    { delayMs: -1 },
    { duplicateCount: 10 },
    { dropBps: 10001 },
    { failureBps: 0.1 },
  ])
    expect(scenario.safeParse({ seed: 1, ...extra }).success).toBe(false)
  expect(JSON.stringify(gatewaySpec)).toContain('/internal/v1/charges')
})
test('provider outcomes and faults repeat across shuffled requests', () => {
  const rules = scenario.parse({ seed: 54, failureBps: 5000, dropBps: 5000 })
  const orders = Array.from({ length: 100 }, (_, n) => String(n))
  const run = (/** @type {string[]} */ refs) =>
    refs.map((orderRef) => {
      const result = simulate({ ...request, orderRef }, rules)
      return [result.status, result.deliveries[0].state].join(':')
    })
  const expected = run(orders)
  expect(new Set(expected).size).toBe(4)
  expect(run(orders.reverse()).reverse()).toEqual(expected)
})
test('duplicates reuse an event ID, stale pending has a separate identity', () => {
  const rules = scenario.parse({
    seed: 42,
    duplicateCount: 3,
    delayMs: 200,
    outOfOrder: true,
  })
  const { deliveries } = simulate(request, rules)
  expect(deliveries).toHaveLength(5)
  expect(new Set(deliveries.slice(0, 4).map((d) => d.eventId)).size).toBe(1)
  expect(deliveries[4].kind).toBe('PENDING')
  expect(deliveries[4].eventId).not.toBe(deliveries[0].eventId)
  expect(deliveries[4].delay).toBeGreaterThan(200)
  expect(
    simulate(request, { ...rules, dropBps: 10000 }).deliveries,
  ).toHaveLength(1)
})
