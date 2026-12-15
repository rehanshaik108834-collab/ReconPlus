import { test, expect } from 'vitest'
import { refundEvent, movementEvent } from '@reconplus/contracts/payments.js'
import { journalsFor } from '../src/post.js'

const paymentId = crypto.randomUUID()
const event = refundEvent.parse({
  eventId: crypto.randomUUID(),
  aggregateId: paymentId,
  aggregateType: 'attempt',
  producer: 'payments',
  schemaVersion: 1,
  type: 'RefundSucceeded',
  sequence: 6,
  occurredAt: new Date().toISOString(),
  correlationId: crypto.randomUUID(),
  causationId: null,
  traceparent: null,
  data: {
    paymentId,
    orderId: crypto.randomUUID(),
    orderRef: 'test',
    merchantId: 'demo',
    gateway: 'MOCK_RAZORPAY',
    chargeProviderId: 'pay_1',
    providerId: 'rfnd_1',
    amountPaise: '10000',
    currency: 'INR',
    refundId: crypto.randomUUID(),
    refundRef: 'R1',
    status: 'SUCCEEDED',
    refundVersion: 3,
    signedGrossPaise: '-10000',
  },
})
test('only successful refunds reverse receivables and fees stay unchanged', () => {
  for (const [type, status, refundVersion] of [
    ['RefundRequested', 'REQUESTED', 1],
    ['RefundPending', 'PENDING', 2],
    ['RefundFailed', 'FAILED', 3],
  ]) {
    const other = movementEvent.parse({
      ...event,
      type,
      data: {
        ...event.data,
        status,
        refundVersion,
        signedGrossPaise: '0',
        providerId: refundVersion === 3 ? 'rfnd_1' : null,
      },
    })
    expect(journalsFor(other)).toEqual([])
  }
  const [entry] = journalsFor(event)
  expect(entry.businessKey).toBe('REFUND:' + event.data.refundId)
  expect(entry.lines).toEqual([
    { accountId: 'SALES_RETURNS', side: 'DEBIT', amountPaise: '10000' },
    {
      accountId: 'RECEIVABLE:MOCK_RAZORPAY',
      side: 'CREDIT',
      amountPaise: '10000',
    },
  ])
  expect(journalsFor({ ...event, eventId: crypto.randomUUID() })).toEqual([
    entry,
  ])
})
test('refund events require matching parent, sign, version and provider identity', () => {
  for (const change of [
    { paymentId: crypto.randomUUID() },
    { status: 'FAILED' },
    { refundVersion: 2 },
    { signedGrossPaise: '10000' },
    { providerId: null },
    { providerId: 'pay_1' },
  ])
    expect(
      movementEvent.safeParse({ ...event, data: { ...event.data, ...change } })
        .success,
    ).toBe(false)
})
