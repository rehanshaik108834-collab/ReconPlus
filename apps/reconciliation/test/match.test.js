import { test, expect } from 'vitest'
import { dueAt, match, expected } from '../src/match.js'
import { normalize, metadata } from '../src/files.js'

const day = '2026-12-15',
  gateway = 'MOCK_STRIPE'
const meta = metadata.parse({
  kind: 'PROVIDER',
  source: gateway,
  gateway,
  businessDate: day,
  externalRef: 'p',
  revision: 1,
  format: 'JSON',
})
const time = '2026-12-15T00:00:00.000Z'
/** @param {number} n @returns {import('../src/match.js').Movement} */
function movement(n) {
  const id = String(n)
  return {
    id,
    event_id: id,
    payment_id: id,
    provider_ref: 'pi_' + id,
    kind: 'CAPTURE',
    gateway,
    occurred_at: new Date(time),
    fact: { amountPaise: '10', orderId: id },
    charges: null,
    journal: {
      businessKey: 'CAPTURE:' + id,
      kind: 'CAPTURE',
      providerId: 'pi_' + id,
      paymentId: id,
      gateway,
      orderId: id,
      sourceId: id,
      journalId: id,
      currency: 'INR',
      effectiveAt: time,
      recordedAt: time,
      debitPaise: '10',
      creditPaise: '10',
      lines: [
        {
          accountId: 'RECEIVABLE:' + gateway,
          side: 'DEBIT',
          amountPaise: '10',
        },
        { accountId: 'SALES', side: 'CREDIT', amountPaise: '10' },
      ],
    },
  }
}
/** @param {string} id @param {import('../src/match.js').Detail[]} lines @returns {import('../src/match.js').Payout} */
function payout(id, lines) {
  return {
    id,
    lines,
    manifest: {
      businessDate: day,
      gateway,
      payoutRef: id,
      transferRef: id,
      currency: 'INR',
      count: lines.length,
      netPaise: String(lines.reduce((s, l) => s + BigInt(l.netPaise), 0n)),
    },
  }
}
/** @param {import('../src/match.js').Payout} p @returns {import('../src/match.js').Bank} */
function bank(p) {
  return {
    id: p.id,
    receipt_event: null,
    journal: null,
    booking: {
      accountRef: 'DEMO_INR',
      bankTxRef: p.id,
      transferRef: p.id,
      bookedAt: time,
      currency: 'INR',
      signedAmountPaise: p.manifest.netPaise,
    },
  }
}
test('100 captures give 98 clean lines, one missing, one wrong fee and one extra', () => {
  const sales = Array.from({ length: 100 }, (_, i) => movement(i))
  const lines = sales.map(expected)
  const payouts = [
    payout('clean', lines.slice(2)),
    payout('fee', [{ ...lines[1], feePaise: '1', netPaise: '9' }]),
    payout('extra', [{ ...lines[0], movementRef: 'orphan' }]),
  ]
  const { groups, independent } = match(sales, payouts, payouts.map(bank))
  expect(groups.flatMap((g) => g.clean)).toHaveLength(98)
  expect(independent.map((i) => i.type)).toEqual(['MISSING_LINE'])
  expect(groups.flatMap((g) => g.issues).map((i) => i.type)).toEqual([
    'FEE_DIFFERENCE',
    'NET_DIFFERENCE',
    'ORPHAN',
  ])
})
test('offsetting components, duplicate rows, ambiguous proof and delayed books block matching', () => {
  const m = movement(1),
    line = expected(m)
  const p = payout('p', [{ ...line, grossPaise: '11', feePaise: '1' }])
  const result = match([m], [p], [bank(p), bank(p)])
  expect(result.groups[0].issues.map((i) => i.type)).toEqual([
    'GROSS_DIFFERENCE',
    'FEE_DIFFERENCE',
    'BANK_AMBIGUOUS',
  ])
  const duplicates = match([m], [payout('p', [line, line])], [])
  expect(duplicates.groups[0].clean).toHaveLength(0)
  expect(
    duplicates.groups[0].issues.filter((i) => i.type === 'DUPLICATE_LINE'),
  ).toHaveLength(2)
  expect(
    match([{ ...m, journal: null }], [payout('p', [line])], []).groups[0]
      .issues[0].type,
  ).toBe('LEDGER_GAP')
})
test('negative credits, different accounts, unmatched credits and missing bank proof stay distinct', () => {
  const m = movement(1),
    p = payout('p', [expected(m)]),
    b = bank(p)
  for (const [patch, type] of [
    [{ signedAmountPaise: '-10' }, 'BANK_REVERSED'],
    [{ accountRef: 'OTHER' }, 'BANK_ACCOUNT'],
    [{ signedAmountPaise: '9' }, 'BANK_AMOUNT'],
  ]) {
    const r = match(
      [m],
      [p],
      [{ ...b, booking: { ...b.booking, .../** @type {object} */ (patch) } }],
    )
    expect(r.groups[0].issues[0].type).toBe(type)
  }
  const other = match(
    [m],
    [p],
    [{ ...b, booking: { ...b.booking, transferRef: 'wrong' } }],
  )
  expect(other.groups[0].issues[0].type).toBe('BANK_MISSING')
  expect(other.independent[0].type).toBe('BANK_EXTRA')
})
test('day cutoff includes one hour of grace in IST across year end', () => {
  expect(new Date(dueAt('2026-12-31')).toISOString()).toBe(
    '2027-01-01T07:30:00.000Z',
  )
})
test('CSV and JSON normalize identically, reject invalid encoding, totals, money and currency atomically', () => {
  const line = expected(movement(1)),
    manifest = payout('p', [line]).manifest
  const csv = [
    'gateway,businessDate,payoutRef,transferRef,currency,count,netPaise',
    'MOCK_STRIPE,2026-12-15,p,p,INR,1,10',
    'grossPaise,feePaise,taxPaise,netPaise,movementRef,kind',
    '10,0,0,10,pi_1,CAPTURE',
  ].join('\r\n')
  const value = normalize(
    meta,
    Buffer.from(JSON.stringify({ manifest, lines: [line] })),
  )
  expect(value.kind).toBe('PROVIDER')
  expect(normalize({ ...meta, format: 'CSV' }, Buffer.from(csv))).toEqual(value)
  for (const doc of [
    Buffer.from([0xff]),
    Buffer.from('not json'),
    Buffer.from(
      JSON.stringify({
        manifest: { ...manifest, currency: 'USD' },
        lines: [line],
      }),
    ),
    ...['1', '0.1', '01', '1e1', 10, '9223372036854775808'].map((netPaise) =>
      Buffer.from(JSON.stringify({ manifest, lines: [{ ...line, netPaise }] })),
    ),
  ])
    expect(normalize(meta, doc).kind).toBe('REJECTED')
})
