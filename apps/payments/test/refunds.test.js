import { test, expect } from 'vitest'
import { refund } from '@reconplus/contracts/provider.js'
import { webhook } from '@reconplus/contracts/webhooks.js'
import { refundInput, paymentSpec } from '../src/contracts.js'
import { validateRefund } from '../src/refund-worker.js'
import { EvidenceConflict } from '../src/dispatch.js'

const request = refund.parse({
  requestRef: crypto.randomUUID(),
  orderRef: 'SALE',
  gateway: 'MOCK_STRIPE',
  amountPaise: '10000',
  currency: 'INR',
  chargeProviderId: 'pi_charge',
})
test('refund API accepts canonical positive paise and a nonblank reason only', () => {
  const valid = {
    refundRef: 'return-01',
    amountPaise: '1',
    reason: '  Defect  ',
  }
  expect(refundInput.parse(valid).reason).toBe('Defect')
  for (const change of [
    { amountPaise: 1 },
    { amountPaise: '0' },
    { amountPaise: '01' },
    { reason: '  ' },
    { reason: 'a\u0000b' },
    { gateway: 'MOCK_STRIPE' },
  ])
    expect(refundInput.safeParse({ ...valid, ...change }).success).toBe(false)
  expect(
    paymentSpec.paths['/api/v1/payments/{id}/refunds'].post.parameters,
  ).toHaveLength(2)
})
test('a refund observation must match the request and name a distinct provider operation', () => {
  const value = {
    ...request,
    status: 'SUCCEEDED',
    providerId: 're_1',
    method: 'CARD',
    observedAt: new Date().toISOString(),
  }
  expect(validateRefund(request, value)).toEqual(value)
  for (const change of [
    { requestRef: crypto.randomUUID() },
    { chargeProviderId: 'pi_other' },
    { providerId: request.chargeProviderId },
    { method: 'UPI' },
    { status: 'CAPTURED' },
    { orderRef: 'other' },
    { amountPaise: '10001' },
    { currency: 'USD' },
  ]) {
    expect(() => validateRefund(request, { ...value, ...change })).toThrow(
      EvidenceConflict,
    )
  }
})
test('a refund callback cannot be interpreted as a charge callback', () => {
  const event = {
    eventId: crypto.randomUUID(),
    requestRef: request.requestRef,
    gateway: request.gateway,
    providerId: 're_1',
    kind: 'REFUND_FAILED',
    amountPaise: '10000',
    currency: 'INR',
    occurredAt: new Date().toISOString(),
  }
  expect(webhook.safeParse(event).success).toBe(false)
  const result = { ...event, chargeProviderId: 'pi_charge' }
  expect(webhook.parse(result)).toEqual(result)
  expect(webhook.safeParse({ ...result, kind: 'FAILED' }).success).toBe(false)
})
