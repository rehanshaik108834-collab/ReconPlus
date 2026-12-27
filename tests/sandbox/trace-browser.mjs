import assert from 'node:assert/strict'
import { once } from 'node:events'
import { chromium } from 'playwright'
import { gateway } from '../../infra/sandbox/guest.mjs'
import { restrictServer } from '../../infra/sandbox/limits.mjs'
import { freePort, localDriver } from '../../infra/sandbox/docker.mjs'
import { SandboxSlot } from '../../infra/sandbox/slot.mjs'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { setTimeout as sleep } from 'node:timers/promises'
const port = Number(await freePort())
const origin = 'http://127.0.0.1:' + port
const docker = promisify(execFile)
async function until(check, ms = 45000) {
  const end = Date.now() + ms
  do {
    if (await check()) return
    await sleep(1000)
  } while (Date.now() < end)
  throw Error('Timed out waiting for ' + check)
}
const driver = localDriver({ test: true })
let project
const slot = new SandboxSlot({
  ...driver,
  async seed(env) {
    project = env.project
    await driver.seed(env)
  },
})
async function service(action, name) {
  assert.match(project, /^rp-slot-[0-9a-f-]{36}$/)
  return docker('docker', [action, project + '-' + name + '-1'], {
    timeout: 60000,
  })
}
async function sql(db, statement) {
  const { stdout } = await docker(
    'docker',
    [
      'exec',
      project + '-postgres-1',
      'psql',
      '-U',
      'postgres',
      '-d',
      db,
      '-Atc',
      statement,
    ],
    { timeout: 20000 },
  )
  return stdout.trim()
}
const guest = gateway(slot, origin)
const server = guest.app.listen(port, '127.0.0.1')
restrictServer(server)
let browser, page
try {
  await once(server, 'listening')
  await slot.start()
  browser = await chromium.launch({
    channel:
      process.env.BROWSER_CHANNEL ||
      (process.platform === 'win32' ? 'chrome' : undefined),
  })
  page = await browser.newPage({
    viewport: { width: 1440, height: 960 },
    reducedMotion: 'reduce',
  })
  const errors = []
  page.on('pageerror', (e) => errors.push(e.message))
  const button = (name) => page.getByRole('button', { name, exact: true })
  const see = (text) => page.getByText(text, { exact: true }).first().waitFor()
  const shot = async (name) => {
    await page.evaluate(() => globalThis.document.fonts.ready)
    assert.ok(
      await page.evaluate(
        () =>
          globalThis.document.documentElement.scrollWidth <=
          globalThis.innerWidth,
      ),
    )
    if (process.env.UI_SHOTS === '1')
      await page.screenshot({
        path: 'docs/console/trace-' + name + '.png',
        animations: 'disabled',
        fullPage: true,
      })
  }
  const read = async (path) => {
    const get = () => page.request.get(origin + '/api/v1/' + path)
    let result = await get()
    for (let retry = 1; result.status() === 503 && retry <= 3; retry++) {
      console.log('Transient 503 during evidence read, retry', retry)
      await sleep(retry * 1000)
      result = await get()
    }
    assert.equal(result.status(), 200)
    return result.json()
  }
  await page.goto(origin + '/overview')
  await button('Enter sandbox').click()
  await page.getByRole('link', { name: 'Visit store' }).click()
  const buy = async (mode) => {
    await page.goto(origin + '/store')
    await button('Add to cart, Stepwell').click()
    await page.getByLabel('Provider confirmation').selectOption(mode)
    await button('Pay ₹650.00').click()
    await page.getByRole('link', { name: 'Engineering view' }).click()
    await see('Event inspector')
    const id = new URL(page.url()).searchParams.get('receipt')
    assert.match(id, /^[a-f0-9-]{36}$/)
    return id
  }
  const timeline = (id) => read('payments/' + id + '/timeline')
  const has = async (id, kind, outcome) =>
    (await timeline(id)).items.some(
      (e) => e.kind === kind && e.outcome === outcome,
    )
  const slow = await buy('RL')
  const late = await buy('RD')
  const lateStart = Date.now()
  const fast = await buy('AD')
  await shot('pending')
  await until(() => has(fast, 'LOOKUP', 'APPLIED'))
  assert.equal((await read('payments/' + slow)).status, 'PENDING')
  await service('restart', 'payments')
  await until(
    async () =>
      (
        await docker('docker', [
          'inspect',
          '--format',
          '{{.State.Health.Status}}',
          project + '-payments-1',
        ])
      ).stdout.trim() === 'healthy',
    90000,
  )
  await until(
    async () =>
      (await sql(
        'payments_db',
        "select count(*) from app.dispatch_jobs where payment_id='" +
          slow +
          "' and poll_after-pending_since=interval '60 seconds'",
      )) === '1',
  )
  await until(() => has(fast, 'WEBHOOK', 'ALREADY_APPLIED'))
  await page.reload()
  await see('Event inspector')
  const lookup = page
    .locator('.route-map a')
    .filter({ hasText: 'Provider lookup' })
  await lookup.focus()
  await page.keyboard.press('Enter')
  await page
    .locator('.inspector')
    .filter({ hasText: 'No new charge' })
    .waitFor()
  const selected = page.url()
  await page.reload()
  await page
    .locator('.inspector')
    .filter({ hasText: 'No new charge' })
    .waitFor()
  assert.equal(page.url(), selected)
  await page.route(
    '**/api/v1/payments/' + fast + '/timeline',
    (route) => route.fulfill({ status: 503 }),
    { times: 1 },
  )
  await page.reload()
  await see('Service unavailable. Please retry.')
  await page.locator('.trace .request-error button').first().click()
  await page
    .locator('.inspector')
    .filter({ hasText: 'No new charge' })
    .waitFor()
  await shot('desktop')
  await page.setViewportSize({ width: 390, height: 844 })
  await shot('phone')
  await page
    .locator('.route-map a')
    .filter({ hasText: 'Webhook intake' })
    .click()
  await page
    .locator('.inspector:focus')
    .filter({ hasText: 'original result stands' })
    .waitFor()
  assert.ok(
    await page
      .locator('.inspector')
      .evaluate(
        (el) => el.getBoundingClientRect().top < globalThis.innerHeight,
      ),
  )
  await lookup.click()
  await page
    .locator('.inspector:focus')
    .filter({ hasText: 'No new charge' })
    .waitFor()
  await page.setViewportSize({ width: 768, height: 940 })
  await page.addStyleTag({ content: 'html{font-size:200%!important}' })
  await page.evaluate(() => globalThis.scrollTo(0, 0))
  await shot('zoom')
  await page.getByRole('link', { name: 'View in Payments' }).click()
  await page.getByRole('link', { name: 'Engineering view' }).click()
  await see('Event inspector')
  assert.equal(new URL(page.url()).searchParams.get('receipt'), fast)
  console.log(
    'PASS accelerated lookup, simultaneous real-time pending, worker restart, late callback and selected event after reload',
  )
  const lost = await buy('AL')
  await until(
    async () =>
      (await sql(
        'payments_db',
        "select count(*) from app.dispatch_jobs where payment_id='" +
          lost +
          "' and completed_at is not null",
      )) === '1',
  )
  await service('stop', 'chaos-gateway')
  try {
    await until(() => has(lost, 'LOOKUP', 'UNAVAILABLE'))
    assert.equal((await read('payments/' + lost)).status, 'PENDING')
  } finally {
    await service('start', 'chaos-gateway')
  }
  await until(() => has(lost, 'LOOKUP', 'APPLIED'), 90000)
  console.log(
    'PASS unavailable provider left charge pending and recovered on retry',
  )
  await page.goto('about:blank')
  await sleep(Math.max(0, lateStart + 85000 - Date.now()))
  await until(() => has(late, 'WEBHOOK', 'ALREADY_APPLIED'), 120000)
  for (const id of [fast, slow, lost, late]) {
    const detail = await read('payments/' + id)
    assert.equal(detail.status, 'CAPTURED')
    assert.equal(detail.guestTrace, true)
    assert.match(detail.orderRef, /^PRESS-[AR][LD]-[a-f0-9-]{36}$/)
    const history = await timeline(id)
    const events = history.items
    assert.ok(
      events.every((e) =>
        Object.keys(e).every((k) =>
          ['id', 'kind', 'outcome', 'occurredAt', 'subject'].includes(k),
        ),
      ),
    )
    const pending = events.find(
      (e) => e.outcome === 'PENDING' && e.kind === 'PAYMENT',
    )
    const first = events.filter((e) => e.kind === 'LOOKUP').at(-1)
    const elapsed =
      Date.parse(first.occurredAt) - Date.parse(pending.occurredAt)
    assert.ok(
      elapsed >= (id === slow || id === late ? 59950 : 7950),
      String(elapsed),
    )
    assert.equal(
      events.filter((e) => e.kind === 'LOOKUP' && e.outcome === 'APPLIED')
        .length,
      1,
    )
    assert.equal(
      events.filter((e) => e.kind === 'PAYMENT' && e.outcome === 'CAPTURED')
        .length,
      1,
    )
    assert.equal(
      events.filter((e) => e.kind === 'WEBHOOK').length,
      id === fast || id === late ? 1 : 0,
    )
    assert.equal(history.journals.filter((j) => j.kind === 'CAPTURE').length, 1)
    assert.equal(
      await sql(
        'simulator_db',
        "select count(*) from app.provider_operations where order_ref='" +
          detail.orderRef +
          "' and charge_provider_id is null",
      ),
      '1',
    )
    console.log(
      'PASS',
      detail.orderRef.slice(6, 8),
      elapsed,
      'ms to first lookup, one charge, one capture and one capture journal',
    )
  }
  assert.deepEqual(errors, [])
} catch (error) {
  console.error((await page?.locator('body').innerText())?.slice(-550))
  throw error
} finally {
  server.close()
  server.closeAllConnections()
  guest.close()
  try {
    await browser?.close()
  } finally {
    await slot.stop()
  }
}
