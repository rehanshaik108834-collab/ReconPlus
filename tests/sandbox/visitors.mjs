import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { setTimeout as delay } from 'node:timers/promises'
import { request } from 'playwright'
import { gateway } from '../../infra/sandbox/guest.mjs'
import { restrictServer } from '../../infra/sandbox/limits.mjs'
import { freePort, localDriver } from '../../infra/sandbox/docker.mjs'
import { SandboxSlot } from '../../infra/sandbox/slot.mjs'
import { verifyBaseline } from '../../infra/sandbox/business.mjs'
import { seedClient } from '../../infra/sandbox/seed.mjs'

const port = Number(await freePort())
const origin = 'http://127.0.0.1:' + port
const driver = localDriver({ test: true })
for (const step of ['cleanup', 'create', 'verify', 'seed', 'viewer']) {
  const operation = driver[step]
  driver[step] = async (...args) => {
    const start = performance.now()
    try {
      const result = await operation(...args)
      console.log(
        'Completed',
        step,
        'in ms',
        Math.round(performance.now() - start),
      )
      return result
    } catch (error) {
      console.error(
        'Failed',
        step,
        'after ms',
        Math.round(performance.now() - start),
        error.name,
        error.code,
      )
      throw error
    }
  }
}
let environment,
  offset = 0
const slot = new SandboxSlot({
  ...driver,
  async seed(env) {
    await driver.seed(env)
    environment = env
  },
})
const guest = gateway(slot, origin, undefined, () => Date.now() + offset)
const server = guest.app.listen(port, '127.0.0.1')
restrictServer(server)
const clients = []
async function visitor(storageState) {
  const client = await request.newContext({
    baseURL: origin + '/api/v1/',
    extraHTTPHeaders: { Origin: origin },
    storageState,
  })
  clients.push(client)
  return client
}
async function read(client, path, status = 200) {
  const response = await client.get(path)
  assert.equal(response.status(), status, path)
  if (status === 200) return response.json()
}
const enter = (client) =>
  client.post('guest', { headers: { 'X-ReconPlus-Guest': 'enter' } })
const change = (client, session, path) =>
  client.post('guest/' + path, {
    headers: { 'X-CSRF-Token': session.csrfToken },
  })
const current = 'sessions/current'
async function race(group) {
  const result = await Promise.all(group.map(enter))
  const statuses = result.map((r) => r.status())
  assert.ok(statuses.every((s) => [204, 409, 503].includes(s)))
  assert.equal(statuses.filter((s) => s === 204).length, 1)
  const winner = group[statuses.indexOf(204)]
  for (const other of group.filter((c) => c !== winner)) {
    await read(other, current, 401)
    await read(other, 'overview', 401)
    assert.equal((await other.get(origin + '/')).status(), 200)
  }
  console.log(
    'PASS exclusive admission for',
    group.length,
    'visitors, other clients retain public access',
  )
  return winner
}
async function waitFor(check, label, timeout = 180000) {
  const end = Date.now() + timeout
  while (Date.now() < end) {
    assert.notEqual(slot.state, 'blocked')
    if (await check()) return
    await delay(500)
  }
  throw Error('Timed out awaiting ' + label + ' during ' + slot.state)
}
async function baseline(client, remaining) {
  verifyBaseline(await read(client, 'overview'))
  const list = await read(client, 'payments')
  assert.equal(list.items.length, 13)
  assert.equal(list.guestRemaining, remaining)
  for (const source of ['mine', 'simulator'])
    assert.equal(
      (await read(client, 'payments?source=' + source)).items.length,
      0,
    )
}
try {
  await once(server, 'listening')
  await slot.start()
  const group = await Promise.all(Array.from({ length: 4 }, () => visitor()))
  const first = await race(group)
  const others = group.filter((c) => c !== first)
  const stale = await visitor(await first.storageState())
  const session = await read(first, current)
  const operations = await change(first, session, 'role/operations')
  assert.equal(operations.status(), 200)
  const active = await operations.json()
  assert.equal((await change(stale, session, 'role/finance')).status(), 403)
  assert.equal((await change(others[0], active, 'reset')).status(), 401)
  await read(first, 'audit', 403)
  const key = randomUUID()
  const issue = () =>
    first.post('guest/payments', {
      headers: { 'X-CSRF-Token': active.csrfToken, 'Idempotency-Key': key },
      data: {},
    })
  const replies = await Promise.all([issue(), issue()])
  assert.deepEqual(
    replies.map((r) => r.status()),
    [202, 202],
  )
  const { paymentId } = await replies[0].json()
  assert.equal((await replies[1].json()).paymentId, paymentId)
  assert.equal((await read(first, 'payments')).guestRemaining, 4)
  console.log(
    'PASS stale role proof, mismatched cookie, restricted API and concurrent payment retry',
  )
  const api = seedClient(environment)
  let pending
  try {
    const admin = await api.login('admin')
    const scenario = await admin.post('/chaos/scenarios', 'visitor-drop', {
      seed: 77,
      dropBps: 10000,
    })
    await admin.post('/chaos/bursts', 'pending-reset', {
      gateway: 'MOCK_RAZORPAY',
      scenarioId: scenario.scenarioId,
      count: 1,
    })
    await waitFor(
      async () => {
        const { items } = await read(first, 'payments?source=simulator')
        pending = items[0]?.paymentId
        return items[0]?.status === 'PENDING'
      },
      'pending callback',
      30000,
    )
  } finally {
    await api.close()
  }
  const reset = await change(first, active, 'reset')
  assert.equal(reset.status(), 202)
  await read(stale, current, 401)
  await read(stale, 'payments/' + paymentId, 401)
  assert.equal((await enter(others[0])).status(), 409)
  await waitFor(
    async () => !(await read(first, current)).resetting,
    'reserved replacement',
  )
  await baseline(first, 4)
  for (const id of [paymentId, pending])
    await read(first, 'payments/' + id, 404)
  assert.equal((await read(first, current)).demoRole, 'operations')
  console.log(
    'PASS reset during pending recovery, old cookie revoked and replacement reserved',
  )
  offset = 1200001
  await read(first, current, 401)
  assert.ok([409, 503].includes((await enter(others[0])).status()))
  await waitFor(() => slot.state === 'ready', 'expiry cleanup')
  const next = await race(others)
  const session2 = await read(next, current)
  assert.equal(session2.demoRole, 'guided')
  assert.notEqual(session2.user.id, active.user.id)
  await baseline(next, 5)
  await read(first, 'overview', 401)
  assert.equal((await change(first, active, 'reset')).status(), 401)
  for (const id of [paymentId, pending]) await read(next, 'payments/' + id, 404)
  console.log(
    'PASS new visitor receives clean books, fresh budget and no previous transaction access',
  )
} finally {
  server.close()
  server.closeAllConnections()
  guest.close()
  try {
    await Promise.all(clients.map((c) => c.dispose()))
  } finally {
    await slot.stop()
  }
}
assert.equal(slot.state, 'closed')
console.log('PASS visitor test shutdown')
