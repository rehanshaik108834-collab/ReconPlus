import { execFileSync, spawn } from 'node:child_process'
import { createInterface } from 'node:readline'
import { once } from 'node:events'
import { monitor } from './monitor.mjs'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { callbackStats, readableTail, summary } from './stats.mjs'
import { evaluate } from './gates.mjs'
const mode = process.argv[2]
if (!['smoke', 'burst', 'full'].includes(mode))
  throw Error('Expected smoke, burst or full')
const resume = process.env.LOAD_RESUME
const project = resume || 'reconplus-load-' + randomUUID()
const dir = 'coverage/load/' + project
if (
  resume &&
  (!/^reconplus-load-[a-f0-9-]{36}$/.test(project) ||
    !existsSync(dir + '/environment.json'))
)
  throw Error('Unknown benchmark checkpoint')
mkdirSync(dir, { recursive: true })
const options = {
  timeout: 2700000,
  maxBuffer: 64 * 1024 * 1024,
  encoding: 'utf8',
}
const command = [
  'compose',
  '-p',
  project,
  '-f',
  'compose.yaml',
  '-f',
  'tests/load/compose.yaml',
  '--profile',
  'demo',
]
const docker = (...args) => execFileSync('docker', args, options)
const compose = (...args) => docker(...command, ...args)
function save(name, data) {
  writeFileSync(
    dir + '/' + name + '.json',
    JSON.stringify(data, null, 2) + '\n',
  )
}
const services = [
  'ops-api',
  'ops-events',
  'payments',
  'payment-events',
  'chaos-gateway',
  'webhook-intake',
  'intake-events',
  'ledger',
  'ledger-events',
  'recon',
  'recon-events',
]
console.log('Benchmark', project)
// Keep the same client runtime for paced traffic and the burst. The driver
// closes every stage's database and HTTP connections before sending its result.
function startDriver() {
  const child = spawn(
    'docker',
    [
      ...command,
      'run',
      '--rm',
      '--no-deps',
      '-T',
      'benchmark',
      'node',
      'tests/load/bench.mjs',
      '--stream',
    ],
    { windowsHide: true, stdio: ['pipe', 'pipe', 'inherit'] },
  )
  const ended = once(child, 'close')
  const lines = createInterface({ input: child.stdout })[Symbol.asyncIterator]()
  return {
    async measure(name) {
      child.stdin.write(name + '\n')
      for (;;) {
        const { done, value } = await lines.next()
        assert.ok(!done, name + ' driver stopped without a report')
        if (!value.startsWith('RESULT ')) {
          console.log(value)
          continue
        }
        const report = JSON.parse(value.slice(7))
        assert.equal(report.stage, name)
        save(name, report)
        return report
      }
    },
    async close() {
      child.stdin.end()
      const [code] = await ended
      assert.equal(code, 0, 'Benchmark driver failed')
    },
  }
}
let driver
async function task(script, name) {
  const file = dir + '/' + name + '.json'
  if (
    resume &&
    [
      'smoke',
      'sustained',
      'burst',
      'duplicates',
      'import',
      'soak',
      'recovery',
    ].includes(name) &&
    existsSync(file)
  ) {
    console.log('Using recorded stage', name)
    return JSON.parse(readFileSync(file, 'utf8'))
  }
  if (driver && script === 'bench') return driver.measure(name)
  const child = spawn(
    'docker',
    [
      ...command,
      'run',
      '--rm',
      '--no-deps',
      'benchmark',
      'node',
      'tests/load/' + script + '.mjs',
      name,
    ],
    { windowsHide: true, stdio: ['ignore', 'pipe', 'inherit'] },
  )
  const ended = once(child, 'close')
  let result
  for await (const line of createInterface({ input: child.stdout })) {
    if (line.startsWith('RESULT ')) result = JSON.parse(line.slice(7))
    else console.log(line)
  }
  const [code] = await ended
  assert.equal(code, 0, name + ' failed')
  assert.ok(result, name + ' missing report')
  save(name, result)
  return result
}
async function phase(name) {
  console.log('Starting', name)
  const report = await task('bench', name)
  if (report.callbackMs?.n) return report
  const logs = compose('logs', '--no-log-prefix', 'chaos-gateway')
  Object.assign(report, callbackStats(logs, report))
  // A damaged log segment after a restart can truncate a forward read.
  if (resume && report.callbackMs.n === 0 && report.committed) {
    const id = compose('ps', '-q', 'chaos-gateway').trim()
    const recent = readableTail(
      (n) => docker('logs', '--tail', String(n), id),
      report.startedAt,
    )
    Object.assign(report, callbackStats(recent, report))
  }
  save(name, report)
  console.log(JSON.stringify({ ...report, samples: undefined }))
  return report
}
let stop,
  success = false
try {
  if (!resume) {
    if (process.env.LOAD_PREBUILT !== 'yes') {
      compose('build', '--quiet', 'migrate')
      compose('build', '--quiet', 'webhook-intake', 'payments', 'chaos-gateway')
    }
    compose('up', '--no-build', '--wait', '--wait-timeout', '180', ...services)
  } else {
    assert.ok(
      compose('ps', '-aq', 'postgres').trim(),
      'Retained project missing',
    )
    compose(
      'up',
      '--no-recreate',
      '--wait',
      '--wait-timeout',
      '180',
      ...services,
    )
  }
  const ids = compose('ps', '-q', ...services, 'postgres', 'redpanda')
    .trim()
    .split(/\s+/)
  const [engine, cpu, memory] = docker(
    'info',
    '--format',
    '{{.ServerVersion}} {{.NCPU}} {{.MemTotal}}',
  )
    .trim()
    .split(' ')
  const host = { engine, cpu: Number(cpu), memory: Number(memory) }
  const images = JSON.parse(docker('inspect', ...ids)).map((c) => ({
    service: c.Config.Labels['com.docker.compose.service'],
    image: c.Config.Image,
    id: c.Image,
    cpus: c.HostConfig.NanoCpus,
    cpuSet: c.HostConfig.CpusetCpus,
    memory: c.HostConfig.Memory,
  }))
  const topics = compose('exec', '-T', 'redpanda', 'rpk', 'topic', 'list')
  const postgres = JSON.parse(
    compose(
      'exec',
      '-T',
      'postgres',
      'psql',
      '-XAt',
      '-U',
      'postgres',
      '-c',
      `SELECT json_object_agg(name,current_setting(name)) FROM pg_settings
       WHERE name IN ('fsync','synchronous_commit','full_page_writes',
         'wal_sync_method','wal_init_zero','wal_compression','shared_buffers',
         'max_wal_size','checkpoint_timeout','commit_delay','commit_siblings')`,
    ),
  )
  for (const name of ['fsync', 'synchronous_commit', 'full_page_writes'])
    assert.equal(postgres[name], 'on', 'Missing durability setting ' + name)
  save(resume ? 'resumed-environment' : 'environment', {
    host,
    images,
    postgres,
    topics,
    node: compose('exec', '-T', 'payments', 'node', '--version').trim(),
  })
  stop = monitor(project, dir, ids)
  let burst
  driver = startDriver()
  try {
    const smoke = await phase('smoke')
    assert.deepEqual(
      evaluate(smoke).issues,
      [],
      'Smoke checks failed, stopping before further load',
    )
    if (mode === 'full') await phase('sustained')
    if (mode !== 'smoke') burst = await phase('burst')
  } finally {
    await driver.close()
    driver = undefined
  }
  if (mode === 'burst') {
    await task('verify', 'source')
    assert.deepEqual(evaluate(burst).issues, [])
  }
  if (mode === 'full') {
    for (const name of ['duplicates', 'import'])
      console.log(await task('workloads', name))
    await phase('soak')
    console.log(await task('workloads', 'recovery'))
    console.log(await task('verify', 'source'))
    await (
      await import('./restore.mjs')
    ).restore({ compose, task, save, services })
    execFileSync(process.execPath, ['tests/load/report.mjs', project], {
      stdio: 'inherit',
    })
  }
  success = true
} finally {
  if (stop) {
    const samples = await stop()
    save('resources', {
      cpu: summary(samples.map((s) => s.cpu).filter(Number.isFinite)),
      memoryMiB: summary(samples.map((s) => s.mib).filter(Number.isFinite)),
    })
  }
  if (!resume && (success || process.env.RETAIN_FAILED_LOAD !== 'yes'))
    compose('down', '--volumes')
  else console.log('Retained benchmark project', project)
}
