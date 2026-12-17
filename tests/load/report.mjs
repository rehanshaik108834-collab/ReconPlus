import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import assert from 'node:assert/strict'
import { evaluate, recoveryIssues, resources } from './gates.mjs'
const project = process.argv[2]
if (!/^reconplus-load-[a-f0-9-]{36}$/.test(project))
  throw Error('Pass a load project ID')
const dir = 'coverage/load/' + project
const read = (name) =>
  JSON.parse(readFileSync(dir + '/' + name + '.json', 'utf8'))
const environment = read('environment')
const resumed = existsSync(dir + '/resumed-environment.json')
if (resumed) {
  const images = (env) =>
    Object.fromEntries(env.images.map((i) => [i.service, i.id]))
  const resumedEnvironment = read('resumed-environment')
  assert.deepEqual(images(resumedEnvironment), images(environment))
  if (environment.postgres)
    assert.deepEqual(resumedEnvironment.postgres, environment.postgres)
}
const interrupted = existsSync(dir + '/interrupted.json')
  ? read('interrupted')
  : null
const data = readFileSync(dir + '/resources.jsonl', 'utf8')
  .trim()
  .split(/\r?\n/)
  .map((s) => JSON.parse(s))
const stages = ['smoke', 'sustained', 'burst', 'soak'].map((name) => {
  const report = read(name)
  const elapsed = report.samples.map((s) => [
    s.s,
    s.total,
    s.captured,
    s.oldest,
    s.waiting,
  ])
  return {
    ...evaluate(report),
    wal: report.wal,
    seed: report.seed,
    startUTC: new Date(report.startedAt).toISOString(),
    resources: resources(data, report),
    queue: elapsed,
  }
})
const duplicates = read('duplicates'),
  file = read('import'),
  recovery = read('recovery'),
  source = read('source'),
  restore = read('restore')
const issues = stages.flatMap((s) => s.issues.map((i) => s.stage + ': ' + i))
if (recovery.recoverySeconds.n !== 20 || recovery.recoverySeconds.max > 90)
  issues.push('Recovery outside target')
if (duplicates.ackMs.p95 >= 200)
  issues.push('Duplicate callback p95 reached or exceeded 200 ms')
if (restore.deadlocks) issues.push('PostgreSQL deadlock detected')
if (source.exhausted)
  issues.push('Callback attempts exhausted: ' + source.exhausted)
if (stages.some((s) => s.stage !== 'burst' && !s.resources.samples))
  issues.push('Resource samples missing')
assert.equal(file.lines, 10000)
assert.ok(file.retrySameImport)
assert.equal(duplicates.extraJournals, 0)
assert.equal(duplicates.extraReceipts, 0)
const beforeSoak = stages
  .filter((s) => s.stage !== 'soak')
  .reduce((sum, s) => sum + s.committed, 0)
const unscored = interrupted ? interrupted.payments - beforeSoak : 0
assert.ok(unscored >= 0)
if (interrupted) {
  assert.equal(interrupted.receipts, interrupted.payments)
  assert.equal(interrupted.driftPaise, '0')
}
assert.equal(
  source.receipts,
  stages.reduce((sum, s) => sum + s.committed, unscored),
)
assert.equal(source.imports, 10000)
assert.ok(source.auditEvents > 0)
assert.equal(duplicates.requests, 1000)
assert.ok(BigInt(source.duplicates) >= BigInt(duplicates.requests))
assert.equal(source.driftPaise, '0')
assert.equal(source.recoveredDrops, 20)
issues.push(...recoveryIssues(source, interrupted))
assert.equal(source.receipts + source.dropped, source.payments)
assert.equal(source.journals, source.payments * 2)
assert.equal(restore.databases, 6)
assert.equal(restore.replayed, 5)
assert.equal(restore.repeated, 5)
assert.equal(restore.controls.payments, source.payments + 1)
assert.deepEqual(restore.controls, read('checkpoint'))
const report = {
  project,
  environment,
  resumed,
  unscored,
  interrupted,
  queueColumns: [
    'elapsed seconds',
    'total committed since startup',
    'total captured since startup',
    'oldest unfinished seconds',
    'locks waiting',
  ],
  stages,
  duplicates,
  file,
  recovery,
  source,
  restore,
  issues,
}
writeFileSync(dir + '/report.json', JSON.stringify(report, null, 2) + '\n')
console.log('Report saved to ' + dir + '/report.json')
console.log('Target misses', issues)
if (issues.length) process.exitCode = 1
