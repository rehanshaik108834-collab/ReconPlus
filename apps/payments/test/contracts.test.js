import { expect, test } from 'vitest'
import { checkout, filters, retry, paymentSpec } from '../src/contracts.js'
import { allowed } from '../src/state.js'
import { validateEvidence } from '../src/dispatch.js'
const request = checkout.parse({
  orderRef: 'demo',
  gateway: 'MOCK_RAZORPAY',
  amountPaise: '100',
  currency: 'INR',
})
test('payment input rejects extra properties and invalid amounts', () => {
  for (const invalid of [
    { merchantId: 'spoof' },
    { scenarioId: crypto.randomUUID() },
    { amountPaise: '0' },
    { amountPaise: '1.00' },
    { currency: 'USD' },
    { gateway: 'invalid' },
  ])
    expect(checkout.safeParse({ ...request, ...invalid }).success).toBe(false)
  expect(retry.safeParse(request).success).toBe(false)
  expect(filters.safeParse({ limit: '101' }).success).toBe(false)
  expect(paymentSpec.paths['/api/v1/payments'].post.responses).toHaveProperty(
    '202',
  )
})
test('only definitive outcomes can terminate pending attempts', () => {
  expect(allowed(null, 'CREATED')).toBe(true)
  expect(allowed('CREATED', 'PENDING')).toBe(true)
  expect(allowed('PENDING', 'FAILED')).toBe(true)
  expect(allowed('PENDING', 'CAPTURED')).toBe(true)
  expect(allowed('CREATED', 'CAPTURED')).toBe(false)
  expect(allowed('CAPTURED', 'PENDING')).toBe(false)
  expect(allowed('FAILED', 'PENDING')).toBe(false)
})
test('gateway evidence must match the original attempt', () => {
  const intent = { ...request, requestRef: crypto.randomUUID() }
  const response = {
    ...intent,
    providerId: 'pay_test',
    method: 'UPI',
    status: 'CAPTURED',
    observedAt: new Date().toISOString(),
  }
  expect(validateEvidence(intent, response)).toEqual(response)
  // The provider may attach its own simulation metadata to an ordinary checkout.
  const scenarioId = crypto.randomUUID()
  const simulated = { ...response, scenarioId }
  expect(validateEvidence(intent, simulated)).toEqual(simulated)
  const requested = { ...intent, scenarioId }
  expect(validateEvidence(requested, simulated)).toEqual(simulated)
  expect(() => validateEvidence(requested, response)).toThrow()
  expect(() =>
    validateEvidence(requested, {
      ...response,
      scenarioId: crypto.randomUUID(),
    }),
  ).toThrow()
  for (const invalid of [
    { amountPaise: '101' },
    { method: 'CARD' },
    { status: 'UNKNOWN' },
    { requestRef: crypto.randomUUID() },
    { providerId: '' },
  ]) {
    expect(() =>
      validateEvidence(intent, { ...response, ...invalid }),
    ).toThrow()
  }
})
