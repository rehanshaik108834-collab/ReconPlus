import { it, expect } from 'vitest'
import { reports } from '../../infra/sandbox/journey.mjs'
import { guideDate, recoveryPolicy } from '../../packages/contracts/sandbox.js'

it('reserves a separate day and lost confirmation only for guided sandbox orders', () => {
  const order = 'GUIDE-2026-12-28-aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
  expect(guideDate(order, true)).toBe('2026-12-28')
  expect(recoveryPolicy(order, true)).toEqual({
    lookupMs: 8000,
    delivery: { dropBps: 10000 },
  })
  expect(guideDate(order, false)).toBeNull()
  expect(recoveryPolicy(order, false)).toBeNull()
  expect(guideDate(order + 'x', true)).toBeNull()
})

it('omits just the refund from revision one without changing either original document', () => {
  const sale = { kind: 'CAPTURE', movementRef: 'sale', netPaise: '117168' }
  const refund = { kind: 'REFUND', movementRef: 'return', netPaise: '-1' }
  const provider = {
    manifest: { transferRef: 'tx', count: 2, netPaise: '117167' },
    lines: [refund, sale],
  }
  const bank = { rows: [{ transferRef: 'tx', signedAmountPaise: '117167' }] }
  const original = structuredClone({ provider, bank })
  expect(reports(provider, bank, 'sale', 'return')).toEqual({
    manifest: { transferRef: 'tx', count: 1, netPaise: '117168' },
    lines: [sale],
  })
  expect({ provider, bank }).toEqual(original)
  expect(() => reports(provider, bank, 'sale', 'other')).toThrow()
  expect(() =>
    reports(
      { ...provider, lines: [sale, sale, refund] },
      bank,
      'sale',
      'return',
    ),
  ).toThrow()
  bank.rows[0].signedAmountPaise = '117166'
  expect(() => reports(provider, bank, 'sale', 'return')).toThrow()
})
