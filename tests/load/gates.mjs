import { profiles, round, summary } from './stats.mjs'
export function recoveryIssues(source, interrupted) {
  const expected = interrupted?.recoveredWithReceipt ?? 0
  if (source.recoveredWithReceipt !== expected)
    return [
      'Lookup recoveries with a receipt: ' +
        source.recoveredWithReceipt +
        ' (expected ' +
        expected +
        ')',
    ]
  return []
}
export function evaluate(report) {
  const {
    stage,
    requested,
    admitted,
    sendSeconds,
    drainSeconds,
    admissionMs,
    callbackMs,
    journalMs,
    samples,
  } = report
  const issues = []
  const wallMs = report.finishedAt - report.startedAt
  const elapsedMs = Math.round((sendSeconds + drainSeconds) * 1000)
  const target = profiles[stage]
  if (report.callbackRepeats)
    issues.push('Repeated successful callback delivery')
  if (!target) throw Error('Unknown profile')
  if (
    stage === 'burst' &&
    report.peakConcurrent !== undefined &&
    report.peakConcurrent !== target.count
  )
    issues.push('Concurrent request count missed')
  const size = target.count ?? target.rate * target.seconds
  if (
    requested !== size ||
    admitted !== size ||
    report.committed !== size ||
    report.errorPercent !== 0 ||
    report.callbackErrors !== 0
  )
    issues.push('Admission or callback failure')
  if (
    target.seconds &&
    (sendSeconds < target.seconds - 0.01 ||
      report.acceptedPerSec < target.rate * 0.99)
  )
    issues.push('Offered rate missed by more than 1%')
  if (samples.length < 2 || report.missedSamples)
    issues.push('Incomplete queue samples')
  if (
    !Number.isFinite(wallMs - elapsedMs) ||
    Math.abs(wallMs - elapsedMs) > 2000
  )
    issues.push('Wall clock discontinuity')
  for (const [name, stat, limit] of [
    ['admission', admissionMs, 300],
    ['callback', callbackMs, 200],
    ['journal', journalMs, 5000],
  ]) {
    if (stat?.n !== size || !Number.isFinite(stat?.p95))
      issues.push(name + ' samples incomplete')
    if (stat?.p95 >= limit)
      issues.push(name + ' p95 reached or exceeded ' + limit + ' ms')
  }
  const final = report.final
  if (
    final.captured !== final.total ||
    final.movements !== final.total ||
    final.journals !== final.total * 2 ||
    final.facts !== final.journals ||
    final.receipts !== final.total ||
    final.sent + final.exhausted !== final.total
  )
    issues.push('Unfinished work after drain')
  return {
    stage,
    requested,
    admitted,
    committed: report.committed,
    peakConcurrent: report.peakConcurrent,
    errors: report.errors,
    schedulePauseMs: report.schedulePauseMs,
    errorPercent: report.errorPercent,
    callbackErrors: report.callbackErrors,
    callbackRepeats: report.callbackRepeats,
    wallSeconds: round(wallMs / 1000),
    sendSeconds,
    drainSeconds,
    acceptedPerSec: report.acceptedPerSec,
    completedPerSec: report.completedPerSec,
    completedAtEnd: report.completedAtEnd,
    admissionMs,
    callbackMs,
    journalMs,
    scheduleSlipMs: report.scheduleSlipMs,
    sampleCount: samples.length,
    missedSamples: report.missedSamples,
    maxSampledPending: Math.max(...samples.map((s) => s.total - s.captured)),
    maxSampledPendingAgeSeconds: round(
      Math.max(...samples.map((s) => s.oldest)),
    ),
    maxSampledWaitingLocks: Math.max(...samples.map((s) => s.waiting)),
    issues,
  }
}
export function resources(measurements, report) {
  const data = measurements.filter(
    (m) => m.at >= report.startedAt && m.at <= report.finishedAt,
  )
  if (!data.length) return { samples: 0 }
  const free = data.map((m) => m.hostFreeMiB).filter(Number.isFinite)
  return {
    samples: data.length,
    minHostFreeMiB: free.length ? Math.min(...free) : undefined,
    longestGapSeconds: round(
      Math.max(
        ...data.map((m, i) => m.at - (data[i - 1]?.at ?? report.startedAt)),
        report.finishedAt - data.at(-1).at,
      ) / 1000,
    ),
    cpuPercent: summary(data.map((m) => m.cpu)),
    memoryMiB: summary(data.map((m) => m.mib)),
    firstMiB: data[0].mib,
    lastMiB: data.at(-1).mib,
  }
}
