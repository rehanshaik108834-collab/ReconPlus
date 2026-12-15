import { test, expect } from 'vitest'
import fc from 'fast-check'
import { MAX_PAISE, feePaise } from '@reconplus/money/index.js'
import { paymentEvent } from '@reconplus/contracts/payments.js'
import { journalsFor, inspect } from '../src/post.js'

const id = crypto.randomUUID()
function capture(gross = 120000n) {
  const fee = feePaise(gross, 200)
  return {
    eventId: crypto.randomUUID(),
    producer: 'payments',
    schemaVersion: 1,
    sequence: 3,
    type: 'Captured',
    aggregateId: id,
    aggregateType: 'attempt',
    occurredAt: new Date().toISOString(),
    traceparent: null,
    correlationId: crypto.randomUUID(),
    causationId: null,
    data: {
      paymentId: id,
      orderId: crypto.randomUUID(),
      orderRef: 'test',
      merchantId: 'demo',
      gateway: 'MOCK_RAZORPAY',
      providerId: 'pay_example',
      currency: 'INR',
      amountPaise: String(gross),
      status: 'CAPTURED',
      feePolicyId: 'upi-demo-v1',
      expectedFeePaise: String(fee),
      expectedTaxPaise: String(feePaise(fee, 1800)),
    },
  }
}
test('gross sales, fee expense and tax give the modeled net receivable', () => {
  const event = paymentEvent.parse(capture())
  const journals = journalsFor(event)
  expect(
    journals.map((j) =>
      j.lines.map((l) => [l.accountId, l.side, l.amountPaise]),
    ),
  ).toEqual([
    [
      ['RECEIVABLE:MOCK_RAZORPAY', 'DEBIT', '120000'],
      ['SALES', 'CREDIT', '120000'],
    ],
    [
      ['PROCESSING_FEE', 'DEBIT', '2400'],
      ['FEE_TAX', 'DEBIT', '432'],
      ['RECEIVABLE:MOCK_RAZORPAY', 'CREDIT', '2832'],
    ],
  ])
  expect(journalsFor({ ...event, eventId: crypto.randomUUID() })).toEqual(
    journals,
  )
  expect(journalsFor(paymentEvent.parse(capture(24n)))).toHaveLength(1)
  expect(journalsFor(paymentEvent.parse(capture(25n)))[1].lines).toHaveLength(2)
})
test('all valid amounts including max bigint balance with positive lines', () => {
  fc.assert(
    fc.property(fc.bigInt({ min: 1n, max: MAX_PAISE }), (gross) => {
      const rows = journalsFor(paymentEvent.parse(capture(gross)))
      for (const { lines } of rows) {
        expect(lines.length).toBeGreaterThanOrEqual(2)
        expect(lines.every((l) => BigInt(l.amountPaise) > 0n)).toBe(true)
        expect(
          lines.reduce(
            (sum, l) =>
              sum + (l.side === 'DEBIT' ? 1n : -1n) * BigInt(l.amountPaise),
            0n,
          ),
        ).toBe(0n)
      }
    }),
    { examples: [[MAX_PAISE], [1n]] },
  )
})
test('reject mismatched identity, currency, policy, routing, fee and invalid amounts', () => {
  const event = capture()
  for (const change of [
    { amountPaise: '123.4' },
    { amountPaise: '0' },
    { expectedFeePaise: '2399' },
    { expectedTaxPaise: '433' },
    { providerId: null },
    { paymentId: crypto.randomUUID() },
    { currency: 'USD' },
    { feePolicyId: 'unknown' },
    {
      feePolicyId: 'card-demo-v1',
      rates: { feeBps: 200, taxBps: 1800, rounding: 'HALF_UP' },
    },
    { rates: { feeBps: 10, taxBps: 1800, rounding: 'HALF_UP' } },
  ]) {
    expect(
      paymentEvent.safeParse({ ...event, data: { ...event.data, ...change } })
        .success,
    ).toBe(false)
  }
  const message = {
    key: Buffer.from('bad'),
    offset: '1',
    value: Buffer.from(JSON.stringify(event)),
  }
  expect(inspect(message).code).toBe('INVALID_ROUTE')
  expect(inspect({ ...message, key: Buffer.from(id) }).code).toBe('VALID')
})
test('nonfinancial events never post and new rates use the original snapshot', () => {
  const event = capture()
  for (const [type, status, sequence] of [
    ['AttemptCreated', 'CREATED', 1],
    ['Pending', 'PENDING', 2],
    ['Failed', 'FAILED', 3],
  ]) {
    expect(
      journalsFor(
        paymentEvent.parse({
          ...event,
          type,
          sequence,
          data: { ...event.data, status },
        }),
      ),
    ).toEqual([])
  }
  const free = {
    ...event.data,
    feePolicyId: 'promo',
    rates: { feeBps: 0, taxBps: 0, rounding: 'HALF_UP' },
    expectedFeePaise: '0',
    expectedTaxPaise: '0',
  }
  expect(
    journalsFor(paymentEvent.parse({ ...event, data: free })),
  ).toHaveLength(1)
})
