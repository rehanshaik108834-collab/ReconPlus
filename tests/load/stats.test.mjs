import { expect, test } from 'vitest'
import {
  summary,
  callbackStats,
  readableTail,
  walActivity,
  peakOverlap,
} from './stats.mjs'
import { evaluate, recoveryIssues, resources } from './gates.mjs'

test('peak counts only overlapping requests', () => {
  const all = Array.from({ length: 100 }, (_, i) => ({ start: i, end: 101 }))
  expect(peakOverlap(all)).toBe(100)
  all[0].end = 99
  expect(peakOverlap(all)).toBe(99)
})

test('WAL counters report stage activity and reject invalid snapshots', () => {
  const start = { walWrites: 20, walBytes: 512, walIoMs: 4.567 }
  const end = { walWrites: 22, walBytes: 1536, walIoMs: 8.75 }
  expect(walActivity(start, end)).toEqual({
    writes: 2,
    bytes: 1024,
    ioMs: 4.18,
  })
  expect(() => walActivity(end, start)).toThrow(/reset/)
  expect(() => walActivity(start, { ...end, walBytes: null })).toThrow(
    /Missing/,
  )
})

test('unexpected lookup recoveries fail the score without losing the report', () => {
  const recovery = { recoveredWithReceipt: 1 }
  expect(recoveryIssues({ recoveredWithReceipt: 0 }, null)).toEqual([])
  expect(recoveryIssues(recovery, null)).toEqual([
    'Lookup recoveries with a receipt: 1 (expected 0)',
  ])
  expect(recoveryIssues(recovery, recovery)).toEqual([])
  expect(recoveryIssues({ recoveredWithReceipt: 2 }, recovery)).toHaveLength(1)
})

test('callback samples respect the window, retain failed attempts and require unique successes', () => {
  const event = (time, status) =>
    JSON.stringify({
      time,
      status,
      eventId: 'a',
      durationMs: 5,
      msg: 'callback completed',
    })
  const window = { startedAt: 1, finishedAt: 2 }
  const logs = [
    event(0, 200),
    event(1, 503),
    event(2, 200),
    event(3, 200),
  ].join('\n')
  expect(callbackStats(logs, window)).toMatchObject({
    callbackMs: { n: 1, p95: 5 },
    callbackErrors: 1,
  })
  expect(callbackStats(logs + '\n' + event(2, 200), window)).toMatchObject({
    callbackMs: { n: 1 },
    callbackRepeats: 1,
    callbackErrors: 1,
  })
  expect(() =>
    callbackStats(event(1, 200).replace('"a"', 'null'), window),
  ).toThrow(/identity/)
})
test('truncated Docker log reads never substitute a stale segment for the current window', () => {
  const lines = [2, 3, 4].map((time) => JSON.stringify({ time }))
  const read = (n) =>
    n > lines.length ? '{"time":1}' : lines.slice(-n).join('\n')
  expect(readableTail(read, 2)).toBe(lines.join('\n'))
  expect(readableTail(() => '', 2)).toBe('')
})
test('percentiles use nearest ranks without mutating observations', () => {
  const values = Array.from({ length: 100 }, (_, i) => 100 - i)
  expect(summary(values)).toEqual({
    n: 100,
    p50: 50,
    p95: 95,
    p99: 99,
    max: 100,
  })
  expect(values[0]).toBe(100)
  expect(summary([])).toEqual({ n: 0 })
  expect(() => summary([NaN])).toThrow()
})
test('load gates reject missing data, backlog and latency at the boundary', () => {
  const report = {
    stage: 'burst',
    peakConcurrent: 100,
    startedAt: 1000,
    finishedAt: 4500,
    sendSeconds: 1.5,
    drainSeconds: 2,
    requested: 100,
    admitted: 100,
    committed: 100,
    errorPercent: 0,
    callbackErrors: 0,
    samples: [
      { total: 2, captured: 1, waiting: 0, oldest: 1 },
      { total: 100, captured: 95, waiting: 2, oldest: 2 },
    ],
    admissionMs: { n: 100, p95: 299 },
    callbackMs: { n: 100, p95: 199 },
    journalMs: { n: 100, p95: 4999 },
    final: {
      total: 100,
      captured: 100,
      movements: 100,
      journals: 200,
      facts: 200,
      receipts: 100,
      sent: 100,
      exhausted: 0,
    },
  }
  expect(evaluate(report)).toMatchObject({
    maxSampledPending: 5,
    maxSampledWaitingLocks: 2,
    issues: [],
  })
  expect(
    evaluate({
      ...report,
      admitted: 99,
      admissionMs: { n: 100, p95: 300 },
      callbackMs: { n: 99, p95: 20 },
      journalMs: { n: 100, p95: 5000 },
      final: { ...report.final, facts: 199 },
    }).issues,
  ).toHaveLength(5)
  for (const finishedAt of [2500, 6500])
    expect(evaluate({ ...report, finishedAt }).issues).toEqual([])
  expect(evaluate({ ...report, peakConcurrent: 99 }).issues).toEqual([
    'Concurrent request count missed',
  ])
  for (const finishedAt of [2499, 6501])
    expect(evaluate({ ...report, finishedAt }).issues).toContain(
      'Wall clock discontinuity',
    )
  expect(
    evaluate({
      ...report,
      admitted: 98,
      committed: 99,
      callbackErrors: 1,
      missedSamples: 1,
      admissionMs: { n: 98, p95: 350 },
    }),
  ).toMatchObject({
    admitted: 98,
    committed: 99,
    issues: [
      'Admission or callback failure',
      'Incomplete queue samples',
      'admission samples incomplete',
      'admission p95 reached or exceeded 300 ms',
    ],
  })
})
test('resource snapshots are scoped to the measured interval', () => {
  const samples = [0, 1, 2, 3].map((at) => ({ at, mib: at * 5, cpu: at * 100 }))
  expect(resources(samples, { startedAt: 1, finishedAt: 2 })).toMatchObject({
    samples: 2,
    firstMiB: 5,
    lastMiB: 10,
    cpuPercent: { max: 200 },
  })
})
