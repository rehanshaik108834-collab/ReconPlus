import assert from 'node:assert/strict'
import { once } from 'node:events'
import { setTimeout as delay } from 'node:timers/promises'
import { request } from 'playwright'
import { gateway } from '../../infra/sandbox/guest.mjs'
import { freePort, localDriver } from '../../infra/sandbox/docker.mjs'
import { SandboxSlot } from '../../infra/sandbox/slot.mjs'
import { seedClient } from '../../infra/sandbox/seed.mjs'
const port = Number(await freePort())
const origin = 'http://127.0.0.1:' + port
const driver = localDriver({ test: true })
let env
const slot = new SandboxSlot({
  ...driver,
  async seed(e) {
    await driver.seed(e)
    env = e
  },
})
const guest = gateway(slot, origin)
const server = guest.app.listen(port, '127.0.0.1')
const agent = await request.newContext({
  baseURL: origin + '/api/v1/',
  extraHTTPHeaders: { Origin: origin },
})
async function read(path) {
  const r = await agent.get(path)
  assert.equal(r.status(), 200, path)
  return r.json()
}
try {
  if (!server.listening) await once(server, 'listening')
  await slot.start()
  assert.equal(
    (
      await agent.post('guest', { headers: { 'X-ReconPlus-Guest': 'enter' } })
    ).status(),
    204,
  )
  const headers = { 'X-CSRF-Token': (await read('sessions/current')).csrfToken }
  const command = (step) => agent.post('guest/journey/' + step, { headers })
  const client = seedClient(env)
  const finance = await client.login('finance')
  const journals = async () => {
    const page = await finance.get('/ledger/journals?limit=100')
    assert.ok(!page.nextCursor)
    return page.items.map((j) => j.id).sort()
  }
  const initial = await journals()
  const seed = await read('exceptions?type=BANK_AMOUNT')
  assert.equal(seed.items.length, 1)
  const independent = await agent.post('guest/payments', {
    headers: { ...headers, 'Idempotency-Key': crypto.randomUUID() },
    data: {},
  })
  assert.equal(independent.status(), 202)
  assert.equal((await command('correct')).status(), 409)
  let previous, held
  for (const step of ['checkout', 'refund', 'settle', 'correct', 'verify']) {
    const result = await Promise.all([command(step), command(step)])
    assert.ok(result.every((r) => r.status() === 202))
    const end = Date.now() + 180000
    let data
    do {
      await delay(900)
      data = await read('guest/journey')
      assert.ok(!data.error, 'Failure in ' + step)
    } while (data.busy && Date.now() < end)
    assert.ok(!data.busy)
    assert.notEqual(data.step, step)
    assert.equal((await command(step)).status(), 202)
    console.log(
      'PASS',
      step,
      'next',
      data.step,
      'journals',
      data.journals.length,
    )
    if (step === 'checkout') assert.ok(data.elapsed >= 7900)
    if (step === 'settle') {
      assert.equal(data.held.expected, '117168')
      assert.equal(data.held.received, '117167')
      held = await read('reconciliation/runs/' + data.held.runId)
      assert.equal(held.summary.held, 1)
      assert.equal(held.summary.cleared, 0)
      assert.equal(held.summary.expected, 2)
      assert.equal(
        (await read('exceptions/' + data.held.caseId)).status,
        'OPEN',
      )
      assert.equal((await journals()).length, initial.length + 6)
    }
    if (step === 'correct') {
      assert.equal(
        (await read('exceptions/' + data.held.caseId)).status,
        'RESOLVED',
      )
      assert.equal(data.corrected.residual, '0')
      previous = await journals()
      assert.equal(previous.length, initial.length + 8)
    }
    if (step === 'verify') {
      assert.deepEqual(await journals(), previous)
      assert.deepEqual(
        await read('reconciliation/runs/' + data.held.runId),
        held,
      )
      const rerun = await read('reconciliation/runs/' + data.replay)
      assert.equal(rerun.summary.cleared, 2)
      assert.equal(rerun.summary.cases, 0)
      assert.equal(rerun.summary.outstandingPaise, '0')
      assert.equal(rerun.summary.unclearedCreditsPaise, '0')
      assert.deepEqual(
        await read('exceptions?type=BANK_AMOUNT&status=OPEN'),
        seed,
      )
      assert.equal((await read('payments')).guestRemaining, 4)
      console.log(
        'PASS no added journals, unchanged held snapshot, separate seeded and independent UPI activity',
      )
    }
  }
  await client.close()
} finally {
  guest.close()
  server.close()
  server.closeAllConnections()
  await agent.dispose()
  await slot.stop()
}
