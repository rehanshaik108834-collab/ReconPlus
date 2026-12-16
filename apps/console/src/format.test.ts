import { expect, test } from 'vitest'
import { day, start, money, paise, resource } from './format'
test('format Indian rupees from exact paise, including absent and negative amounts', () => {
  expect(money(null)).toBe('—')
  expect(money('0')).toBe('₹0.00')
  expect(money('-1')).toBe('−₹0.01')
  expect(money('9007199254740993')).toBe('₹9,00,71,99,25,47,409.93')
})
test('refund entry accepts only exact positive rupees and paise', () => {
  expect(paise('12.5')).toBe(1250n)
  expect(paise('0.01')).toBe(1n)
  for (const v of ['1e3', '0.001', '-8', '1,000', '₹6', '12.', ''])
    expect(paise(v)).toBe(0n)
})
test('IST midnight and inclusive date filters use exclusive end bounds', () => {
  expect(day(Date.parse('2026-12-31T18:30:00Z'))).toBe('2027-01-01')
  expect(start('2027-01-01')).toBe('2026-12-31T18:30:00.000Z')
  expect(start('2027-01-01', 1)).toBe('2027-01-01T18:30:00.000Z')
  expect(start('')).toBeUndefined()
})
test('path segments only accept resource IDs', () => {
  expect(resource('../sessions/current')).toBe('invalid')
  expect(resource('12345678-1234-4321-8123-123456789abc')).toBe(
    '12345678-1234-4321-8123-123456789abc',
  )
})
