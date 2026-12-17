import { setTimeout as sleep } from 'node:timers/promises'
import { randomUUID } from 'node:crypto'
import { createInterface } from 'node:readline'
import { createDriver } from './driver.mjs'
import assert from 'node:assert/strict'
import { counts, databases, close, drain, secret } from './data.mjs'
import { round, summary, profiles, walActivity, peakOverlap } from './stats.mjs'
async function measure(stage) {
  const { pay, disconnect } = createDriver()
  const seed = 14042
  const prefix = stage + '-' + randomUUID().slice(0, 8) + '-'
  const merchant = 'Bearer ' + secret('merchant_token')
  const db = databases()
  const { seconds, rate, count = seconds * rate } = profiles[stage]
  const elapsed = (start) => round((performance.now() - start) / 1000)
  const latencies = [],
    late = [],
    errors = {},
    samples = []
  const ids = new Set()
  const input = { merchant, prefix, seed }
  function record(result, due) {
    late.push(Math.max(0, result.start - due))
    if (result.error) {
      errors[result.error] = (errors[result.error] ?? 0) + 1
    } else {
      ids.add(result.id)
      latencies.push(result.end - (stage === 'burst' ? due : result.start))
    }
  }
  const burst = []
  try {
    const base = await counts(db)
    const start = performance.now()
    const startedAt = Date.now()
    const active = new Set()
    const sampling = new Set()
    let peakConcurrent = 0
    let missedSamples = 0
    let shift = 0
    let sampleAt = 0
    for (let i = 0; i < count; i++) {
      const due = start + (rate ? (i * 1000) / rate : 0) + shift
      if (due > performance.now()) await sleep(due - performance.now())
      if (rate && active.size >= 32) await Promise.race(active)
      // Do not turn a host pause into a second, unplanned burst.
      if (rate && performance.now() - due > 1000)
        shift += performance.now() - due
      const work = pay(input, i).then((result) => {
        if (stage === 'burst') burst.push(result)
        record(result, due)
      })
      const item = work.finally(() => active.delete(item))
      active.add(item)
      peakConcurrent = Math.max(peakConcurrent, active.size)
      if (performance.now() - start >= sampleAt) {
        sampleAt =
          Math.floor((performance.now() - start) / 10000) * 10000 + 10000
        const sample = counts(db)
          .then((c) => {
            samples.push({ s: elapsed(start), ...c })
            if (samples.length % 6 === 0)
              console.log(stage, JSON.stringify(samples.at(-1)))
          })
          .catch(() => {
            missedSamples++
          })
          .finally(() => sampling.delete(sample))
        sampling.add(sample)
      }
    }
    await Promise.all(active)
    if (seconds * 1000 > performance.now() - start)
      await sleep(seconds * 1000 - (performance.now() - start))
    const sent = elapsed(start)
    if (stage === 'burst') peakConcurrent = peakOverlap(burst)
    await Promise.all(sampling)
    const atEnd = await counts(db)
    const admitted = ids.size
    const final = await drain(
      db,
      atEnd.total,
      base.total - base.sent - base.exhausted,
    )
    const end = elapsed(start)
    const finishedAt = Date.now()
    const { rows } = await db.ledger.query(
      `SELECT extract(epoch FROM (recorded_at-effective_at))*1000 AS lag FROM app.journals WHERE kind='CAPTURE' AND payment_id=ANY($1::uuid[])`,
      [[...ids]],
    )
    const report = {
      stage,
      peakConcurrent,
      schedulePauseMs: round(shift),
      committed: atEnd.total - base.total,
      missedSamples,
      seed,
      prefix,
      startedAt,
      finishedAt,
      requested: count,
      admitted,
      errors,
      errorPercent: round(((count - admitted) * 100) / count),
      sendSeconds: sent,
      drainSeconds: round(end - sent),
      acceptedPerSec: round(admitted / sent),
      completedPerSec: round((final.captured - base.captured) / end),
      completedAtEnd: atEnd.captured - base.captured,
      admissionMs: summary(latencies),
      scheduleSlipMs: summary(late),
      journalMs: summary(rows.map((r) => Number(r.lag))),
      wal: walActivity(base, final),
      final,
      samples: [...samples, { s: sent, ...atEnd }],
    }
    assert.equal(rows.length, admitted)
    return report
  } finally {
    disconnect()
    await close(db)
  }
}

async function run(stage) {
  assert.ok(Object.hasOwn(profiles, stage))
  console.log('RESULT ' + JSON.stringify(await measure(stage)))
}
if (process.argv[2] === '--stream') {
  for await (const stage of createInterface({ input: process.stdin }))
    await run(stage)
} else await run(process.argv[2])
