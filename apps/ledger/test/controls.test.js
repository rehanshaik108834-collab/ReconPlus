import { afterEach, test, expect, vi } from 'vitest'
import { completeness } from '../src/controls.js'

afterEach(() => vi.unstubAllGlobals())
test('equal refund totals cannot hide an incorrect refund reference', async () => {
  const refund = {
    refundId: crypto.randomUUID(),
    providerId: 're_original',
    amountPaise: '10000',
  }
  vi.stubGlobal('fetch', async () =>
    Response.json({ items: [{ ...movement, refunds: [refund] }] }),
  )
  const control = await completeness(
    books([
      {
        ...movement,
        refunds: [{ ...refund, providerId: 're_other' }],
        receivablePaise: '107168',
      },
    ]),
    'test',
    filter,
  )
  expect(control.posted).toEqual(control.expected)
  expect(control.complete).toBe(false)
  expect(control.differences).toBe(1)
})
const filter = { asOf: '2026-12-15T00:00:00.000Z' }
const [first, second] = [crypto.randomUUID(), crypto.randomUUID()].sort()
const movement = {
  paymentId: first,
  gateway: 'MOCK_STRIPE',
  providerId: 'pi_1',
  grossPaise: '120000',
  refunds: [],
  feePaise: '2400',
  taxPaise: '432',
}
const other = { ...movement, paymentId: second, providerId: 'pi_2' }
/** @param {object[]} rows */
function books(rows) {
  const query = vi
    .fn()
    .mockResolvedValueOnce({ rows })
    .mockResolvedValueOnce({ rows: [{ unresolved: '0' }] })
  return /** @type {import('pg').Pool} */ (/** @type {unknown} */ ({ query }))
}
test('equal counts and totals cannot conceal offsetting component errors', async () => {
  vi.stubGlobal('fetch', async () =>
    Response.json({ items: [movement, other] }),
  )
  const control = await completeness(
    books([
      {
        ...movement,
        feePaise: '2401',
        taxPaise: '431',
        receivablePaise: '117168',
      },
      {
        ...other,
        feePaise: '2399',
        taxPaise: '433',
        receivablePaise: '117168',
      },
    ]),
    'test',
    filter,
  )
  expect(control.expected).toEqual(control.posted)
  expect(control.complete).toBe(false)
  expect(control.differences).toBe(2)
  expect(control.examples.map((item) => item.code)).toEqual([
    'JOURNAL_MISMATCH',
    'JOURNAL_MISMATCH',
  ])
})
test('a missing payment and an unexpected payment are separate gaps', async () => {
  vi.stubGlobal('fetch', async () => Response.json({ items: [movement] }))
  const report = await completeness(
    books([{ ...other, receivablePaise: '117168' }]),
    'test',
    filter,
  )
  expect(report.examples).toEqual([
    { paymentId: first, code: 'MISSING_JOURNAL' },
    { paymentId: second, code: 'UNEXPECTED_JOURNAL' },
  ])
  expect(report.complete).toBe(false)
})
test('bad source evidence fails closed even with empty books', async () => {
  vi.stubGlobal('fetch', async () =>
    Response.json({ items: [{ ...movement, grossPaise: 1.2 }] }),
  )
  await expect(completeness(books([]), 'test', filter)).rejects.toMatchObject({
    code: 'UNAVAILABLE',
  })
})
