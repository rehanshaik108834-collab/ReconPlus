import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { readFileSync, existsSync } from 'node:fs'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { freePort, localDriver } from '../../infra/sandbox/docker.mjs'
import { verifyBaseline, expected } from '../../infra/sandbox/business.mjs'
import { SandboxSlot } from '../../infra/sandbox/slot.mjs'
const run = promisify(execFile)
async function verifyLimits(env) {
  const { stdout } = await run(
    'docker',
    [
      'ps',
      '--filter',
      'label=com.docker.compose.project=' + env.project,
      '--quiet',
    ],
    { windowsHide: true },
  )
  const ids = stdout.trim().split(/\s+/)
  assert.equal(ids.length, env.services.length)
  const format =
    '{{.Name}} {{.HostConfig.NanoCpus}} {{.HostConfig.Memory}} {{.HostConfig.PidsLimit}} {{index .HostConfig.LogConfig.Config "max-size"}} {{index .HostConfig.LogConfig.Config "max-file"}}'
  const result = await run('docker', ['inspect', '--format', format, ...ids], {
    windowsHide: true,
  })
  for (const line of result.stdout.trim().split(/\r?\n/)) {
    const [name, cpu, memory, pids, size, files] = line.split(' ')
    const mib = name.includes('-redpanda-')
      ? 1536
      : name.includes('-postgres-')
        ? 768
        : 384
    assert.deepEqual(
      [cpu, memory, pids, size, files],
      ['1000000000', String(mib * 1024 * 1024), '128', '5m', '2'],
    )
  }
  console.log(
    'PASS runtime CPU, memory, process and log limits for',
    ids.length,
    'services',
  )
}
const port = await freePort()
const origin = 'http://127.0.0.1:' + port
// A reused port can point to a new generation. Do not pool connections across teardown.
async function request(path, status, headers = {}, body) {
  const response = await fetch(origin + '/api/v1' + path, {
    headers: {
      connection: 'close',
      origin,
      'content-type': 'application/json',
      ...headers,
    },
    method: body ? 'POST' : 'GET',
    body: body && JSON.stringify(body),
    signal: AbortSignal.timeout(15000),
  })
  assert.equal(response.status, status, path + ' returned ' + response.status)
  return response
}
async function check(secret, prior) {
  const merchant = { authorization: 'Bearer ' + secret('merchant_token') }
  if (prior) {
    await request('/sessions/current', 401, { cookie: prior.cookie })
    await request('/payments/' + prior.paymentId, 404, merchant)
    console.log('PASS retired session rejected and previous payment absent')
  }
  const start = performance.now()
  const login = await request(
    '/sessions',
    200,
    {},
    { username: 'viewer', password: secret('ops_viewer') },
  )
  const cookie = login.headers.get('set-cookie').split(';')[0]
  assert.deepEqual((await login.json()).user.roles, ['viewer'])
  const dashboard = async () =>
    (await request('/overview', 200, { cookie })).json()
  verifyBaseline(await dashboard())
  console.log(
    'PASS seeded dashboard, warm viewer login and overview ms',
    Math.round(performance.now() - start),
  )
  const ref = 'PROBE-10482'
  const { paymentId } = await (
    await request(
      '/payments',
      202,
      { ...merchant, 'idempotency-key': randomUUID() },
      {
        gateway: 'MOCK_RAZORPAY',
        orderRef: ref,
        amountPaise: '120000',
        currency: 'INR',
      },
    )
  ).json()
  assert.ok(paymentId)
  for (let i = 0; i < 60; i++) {
    await delay(500)
    const report = await dashboard()
    if (report.partial || report.ledger.outstandingPaise === '117168') continue
    assert.equal(
      report.payments.capturedPaise,
      String(BigInt(expected.gross) + 120000n),
    )
    assert.equal(report.ledger.outstandingPaise, '234336')
    assert.equal(
      report.payments.netExpectedPaise,
      String(BigInt(expected.net) + 117168n),
    )
    assert.equal(report.ledger.driftPaise, '0')
    console.log(
      'PASS synthetic capture reconciles with ledger, expected paise',
      report.payments.netExpectedPaise,
    )
    return { paymentId, cookie }
  }
  throw Error('Capture did not reach the ledger')
}

const driver = localDriver({ test: true, port })
const slot = new SandboxSlot(driver)
const generations = []
const create = driver.create
driver.create = async () => {
  const start = performance.now()
  const env = await create()
  generations.push(env)
  console.log(
    'Prepared',
    env.project,
    'in ms',
    Math.round(performance.now() - start),
  )
  return env
}
async function exercise(env, prior) {
  assert.equal(env.origin, origin)
  return check((name) => readFileSync(join(env.secrets, name), 'utf8'), prior)
}
// Simulate a process exiting after provisioning without a graceful shutdown.
const unlock = await driver.lock()
let abandoned
try {
  await driver.cleanup()
  abandoned = await driver.create()
  await driver.verify(abandoned)
  await verifyLimits(abandoned)
  await assert.rejects(localDriver({ test: true }).lock(), {
    code: 'EADDRINUSE',
  })
  console.log('PASS concurrent supervisor excluded')
} catch (e) {
  await driver.cleanup()
  throw e
} finally {
  await unlock()
}
try {
  await slot.start()
  assert.equal(existsSync(abandoned.secrets), false)
  console.log('PASS orphan recovered before admission')
  const [lease, busy] = await Promise.all([slot.claim(), slot.claim()])
  assert.equal(busy, null)
  assert.ok(slot.owns(lease))
  const retired = await exercise(generations[1])
  const recycling = slot.release(lease)
  assert.equal(slot.owns(lease), false)
  assert.equal(await slot.claim(), null)
  await recycling
  assert.equal(existsSync(generations[1].secrets), false)
  const fresh = await slot.claim()
  assert.ok(slot.owns(fresh))
  await assert.rejects(slot.release(lease), /Inactive/)
  await exercise(generations[2], retired)
  console.log('PASS two fresh generations on one loopback port')
} finally {
  await slot.stop()
}
assert.equal(slot.state, 'closed')
assert.ok(generations.every((g) => !existsSync(g.secrets)))
console.log('PASS supervisor closed and disposable resources removed')
