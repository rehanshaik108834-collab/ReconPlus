import { it, expect } from 'vitest'
import {
  businessDate,
  totals,
  orders,
  expected,
  verifyBaseline,
  upi,
} from '../../infra/sandbox/business.mjs'
import { seedBusiness } from '../../infra/sandbox/seed.mjs'
it('uses the IST settlement date on both sides of midnight', () => {
  expect(businessDate(new Date('2026-12-31T18:29:59.999Z'))).toBe('2026-12-31')
  expect(businessDate(new Date('2026-12-31T18:30:00.000Z'))).toBe('2027-01-01')
})
it('includes distinct orders, full and partial refunds, and the exact story payout', () => {
  expect(new Set(orders.map((row) => row.orderRef)).size).toBe(11)
  expect(orders.filter((o) => o.refund)).toHaveLength(2)
  expect(orders.some((o) => o.refund === o.amountPaise)).toBe(true)
  expect(
    orders.some((o) => o.refund && BigInt(o.refund) < BigInt(o.amountPaise)),
  ).toBe(true)
  expect(
    orders.filter((o) => o.gateway === upi).map((o) => o.orderRef),
  ).toEqual(['10482'])
  expect(totals(orders.filter((o) => o.gateway === upi))).toEqual({
    gross: '120000',
    net: '117168',
    refunded: '0',
  })
  expect(expected).toEqual({
    gross: '1702449',
    refunded: '139900',
    net: '1522370',
  })
})
it('rounds the fee on each capture and keeps fees on refunds', () => {
  expect(
    totals([{ amountPaise: '25' }, { amountPaise: '25', refund: '25' }]),
  ).toEqual({ gross: '50', refunded: '25', net: '23' })
})
it.each(['0', '-1', '0.1', '11'])('rejects invalid refund %s', (refund) => {
  expect(() => totals([{ amountPaise: '10', refund }])).toThrow()
})
it('rejects a non-loopback origin before accessing credentials', async () => {
  await expect(
    seedBusiness({ origin: 'https://example.invalid' }),
  ).rejects.toThrow()
})
it('blocks admission for partial or inconsistent financial evidence', () => {
  const report = {
    partial: false,
    ledger: {
      driftPaise: '0',
      balanced: true,
      outstandingPaise: '117168',
      unallocatedPaise: '117167',
      bankReceivedPaise: '1522369',
    },
    payments: {
      activity: [{ captured: 11, failed: 2, pending: 0 }],
      capturedPaise: '1702449',
      refundedPaise: '139900',
      netExpectedPaise: '1522370',
    },
  }
  verifyBaseline(report)
  expect(() => verifyBaseline({ ...report, partial: true })).toThrow()
  for (const changed of [
    { balanced: false },
    { driftPaise: '1' },
    { bankReceivedPaise: '1522370' },
    { unallocatedPaise: '0' },
  ]) {
    expect(() =>
      verifyBaseline({ ...report, ledger: { ...report.ledger, ...changed } }),
    ).toThrow()
  }
})
