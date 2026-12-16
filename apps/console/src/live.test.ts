import { test, expect } from 'vitest'
import { changes } from './live'
test('live changes coalesce overlapping routes and ignore duplicate or stale entity versions', () => {
  const track = changes()
  const hint = {
    kind: 'payment' as const,
    id: 'p',
    version: 2,
    time: '2026-01-01T00:00:00Z',
  }
  expect(track([hint, hint])).toEqual(
    new Set(['overview', 'payments', 'refunds', 'ledger', 'jobs']),
  )
  expect(track([hint, { ...hint, version: 1 }]).size).toBe(0)
  expect(track([{ ...hint, kind: 'failure', version: 1 }])).toContain(
    'failures',
  )
  expect(track([{ ...hint, version: 3 }])).toContain('payments')
  expect(track([{ ...hint, id: 'other', version: 1 }])).toContain('payments')
})
