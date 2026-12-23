import assert from 'node:assert/strict'
import { feePaise, parsePaise } from '@reconplus/money/index.js'

export function businessDate(now = new Date()) {
  return new Intl.DateTimeFormat('sv-SE', { timeZone: 'Asia/Kolkata' }).format(
    now,
  )
}
export const card = 'MOCK_STRIPE'
export const upi = 'MOCK_RAZORPAY'
export const orders = [
  ['10472', '249900'],
  ['10473', '89900', '89900', 'Order cancelled'],
  ['10474', '189950'],
  ['10475', '64500'],
  ['10476', '359900', '50000', 'One item returned'],
  ['10477', '129900'],
  ['10478', '79500'],
  ['10479', '149999'],
  ['10480', '219000'],
  ['10481', '49900'],
  ['10482', '120000'],
].map(([orderRef, amountPaise, refund, reason]) => ({
  orderRef,
  amountPaise,
  refund,
  reason,
  gateway: orderRef === '10482' ? upi : card,
}))
export function totals(rows) {
  let gross = 0n,
    refunded = 0n,
    net = 0n
  for (const { amountPaise, refund } of rows) {
    const paid = parsePaise(amountPaise)
    const returned = refund === undefined ? 0n : parsePaise(refund)
    assert.ok(returned <= paid, 'Refund exceeds capture')
    const fee = feePaise(paid, 200)
    gross += paid
    refunded += returned
    net += paid - fee - feePaise(fee, 1800) - returned
  }
  return { gross: String(gross), refunded: String(refunded), net: String(net) }
}
export const expected = totals(orders)
export function verifyBaseline(report) {
  assert.equal(report.partial, false)
  const { ledger, payments } = report
  assert.equal(payments.capturedPaise, expected.gross)
  assert.equal(payments.refundedPaise, expected.refunded)
  assert.equal(payments.netExpectedPaise, expected.net)
  assert.equal(payments.activity.length, 1)
  const [activity] = payments.activity
  assert.equal(Number(activity.captured), orders.length)
  assert.equal(Number(activity.failed), 2)
  assert.equal(Number(activity.pending), 0)
  assert.equal(ledger.balanced, true)
  assert.equal(ledger.driftPaise, '0')
  assert.equal(ledger.outstandingPaise, '117168')
  assert.equal(ledger.unallocatedPaise, '117167')
  assert.equal(ledger.bankReceivedPaise, String(BigInt(expected.net) - 1n))
}
