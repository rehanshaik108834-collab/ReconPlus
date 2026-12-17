export const round = (n) => Math.round(n * 100) / 100
export function peakOverlap(intervals) {
  const edges = intervals.flatMap(({ start, end }) => [
    [start, 1],
    [end, -1],
  ])
  edges.sort(([a, x], [b, y]) => a - b || x - y)
  let active = 0,
    peak = 0
  for (const [, delta] of edges) {
    active += delta
    peak = Math.max(peak, active)
  }
  return peak
}
// Cluster-wide counters are asynchronous, including writes by background workers.
export function walActivity(before, after) {
  const delta = (key) => {
    if (!Number.isFinite(before[key]) || !Number.isFinite(after[key]))
      throw Error('Missing WAL counter ' + key)
    const change = after[key] - before[key]
    if (change < 0) throw Error('WAL statistics reset during measurement')
    return change
  }
  return {
    writes: delta('walWrites'),
    bytes: delta('walBytes'),
    ioMs: round(delta('walIoMs')),
  }
}
// After an engine interruption a forward read can end at a damaged line.
// Find the longest intact suffix, stopping once it covers the stage start.
export function readableTail(read, start) {
  let low = 0,
    high = 65536,
    tail = ''
  const last = read(1).trimEnd()
  if (!last) return tail
  while (low < high) {
    const n = Math.ceil((low + high) / 2)
    const log = read(n).trimEnd()
    if (!log.endsWith(last)) {
      high = n - 1
      continue
    }
    tail = log
    low = n
    const first = log.split('\n', 1)[0]
    if (first.startsWith('{') && JSON.parse(first).time <= start) break
  }
  return tail
}
export function callbackStats(log, { startedAt, finishedAt }) {
  const events = new Set()
  const times = []
  let failures = 0
  let repeats = 0
  for (const line of log.split('\n')) {
    if (!line.includes('"callback completed"')) continue
    const r = JSON.parse(line)
    if (!(r.time >= startedAt && r.time <= finishedAt)) continue
    if (r.status !== 200) {
      failures++
      continue
    }
    if (!r.eventId) throw Error('Missing callback identity')
    if (events.has(r.eventId)) {
      repeats++
      continue
    }
    events.add(r.eventId)
    times.push(r.durationMs)
  }
  return {
    callbackMs: summary(times),
    callbackErrors: failures,
    callbackRepeats: repeats,
  }
}
export function summary(values) {
  if (!values.length) return { n: 0 }
  if (!values.every(Number.isFinite)) throw Error('Non-numeric sample')
  const sorted = values.slice().sort((a, b) => a - b)
  const pct = (p) => round(sorted[Math.ceil(p * sorted.length) - 1])
  return {
    n: sorted.length,
    p50: pct(0.5),
    p95: pct(0.95),
    p99: pct(0.99),
    max: pct(1),
  }
}
export const profiles = {
  smoke: { seconds: 40, rate: 25 },
  sustained: { seconds: 600, rate: 25 },
  burst: { seconds: 0, count: 100 },
  soak: { seconds: 1800, rate: 2 },
  probe: { seconds: 0, count: 1 },
}
