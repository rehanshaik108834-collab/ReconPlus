import { restrictServer } from '../../infra/sandbox/limits.mjs'
import assert from 'node:assert/strict'
import { once } from 'node:events'
import { chromium } from 'playwright'
import { gateway } from '../../infra/sandbox/guest.mjs'
import { localDriver, freePort } from '../../infra/sandbox/docker.mjs'
import { SandboxSlot } from '../../infra/sandbox/slot.mjs'
const port = Number(await freePort())
const origin = 'http://127.0.0.1:' + port
const slot = new SandboxSlot(localDriver({ test: true }))
let time
const guest = gateway(slot, origin, undefined, () => time ?? Date.now())
const server = guest.app.listen(port, '127.0.0.1')
restrictServer(server)
let browser, a
try {
  await once(server, 'listening')
  browser = await chromium.launch({
    channel:
      process.env.BROWSER_CHANNEL ||
      (process.platform === 'win32' ? 'chrome' : undefined),
  })
  a = await browser.newPage({ viewport: { width: 1440, height: 960 } })
  const b = await browser.newPage({
    viewport: { width: 390, height: 844 },
    reducedMotion: 'reduce',
  })
  const errors = []
  for (const page of [a, b]) page.on('pageerror', (e) => errors.push(e.message))
  const button = (page, name) => page.getByRole('button', { name, exact: true })
  const enter = (page) => button(page, 'Enter sandbox')
  const ready = (page) =>
    page.getByText('₹15,223.70', { exact: true }).first().waitFor()
  const shot = async (page, name) => {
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
        path: 'docs/console/guest-' + name + '.png',
        animations: 'disabled',
      })
  }
  await a.goto(origin)
  await a.locator('header a').click()
  await enter(a).waitFor()
  assert.equal(await a.locator('input').count(), 0)
  await shot(a, 'entry')
  await a.route(
    '**/api/v1/guest',
    (route) => route.fulfill({ status: 429, headers: { 'Retry-After': '5' } }),
    { times: 1 },
  )
  await enter(a).click()
  await a.getByText(/Try again in 5 seconds/).waitFor()
  await button(a, 'Try again').click()
  await a.getByText(/isn’t ready/).waitFor()
  await b.goto(origin + '/overview')
  await enter(b).waitFor()
  await slot.start()
  console.log(
    'PASS landing available before provisioning and entry without credentials',
  )
  const start = performance.now()
  await button(a, 'Try again').focus()
  await a.keyboard.press('Enter')
  await ready(a)
  console.log('PASS warm entry ms', Math.round(performance.now() - start))
  await a.reload()
  await ready(a)
  await enter(b).click()
  await b.getByText(/Queue position 1/).waitFor()
  await shot(b, 'waiting')
  await b.setViewportSize({ width: 768, height: 940 })
  await b.addStyleTag({ content: 'html {font-size:200% !important}' })
  await shot(b, 'zoom')
  await button(b, 'Leave queue').click()
  await b.getByText(/You left the queue/).waitFor()
  await b.getByRole('link', { name: /Back to the payment story/ }).click()
  await button(b, 'Open case ↗').click()
  await b.getByRole('dialog').waitFor()
  assert.equal((await b.request.get(origin + '/api/v1/overview')).status(), 401)
  assert.deepEqual(
    (await a.context().cookies()).map((c) => c.name),
    ['rp_guest'],
  )
  await a.goto(origin + '/payments')
  await a.getByRole('link', { name: '10482', exact: true }).click()
  await a.getByText('Settlement movements', { exact: true }).waitFor()
  const refund = button(a, 'Refund test payment')
  assert.equal(await refund.count(), 0)
  await a.goto(origin + '/payments')
  const create = button(a, 'New test payment')
  const role = a.getByRole('button', { name: /Switch demo role/ })
  const selectRole = async (name) => {
    await role.click()
    await a.getByRole('radio', { name: new RegExp('^' + name) }).check()
    await button(a, 'Apply role').click()
    await a.getByRole('dialog').waitFor({ state: 'hidden', timeout: 6000 })
    assert.ok(await role.evaluate((el) => el.matches(':focus')))
  }
  await role.focus()
  await a.keyboard.press('Enter')
  await shot(a, 'roles')
  await a.keyboard.press('Escape')
  assert.ok(await role.evaluate((el) => el.matches(':focus')))
  await a.setViewportSize({ width: 768, height: 940 })
  const zoom = await a.addStyleTag({
    content: 'html {font-size:200% !important}',
  })
  await role.click()
  await shot(a, 'roles-zoom')
  await a.keyboard.press('ArrowDown')
  assert.ok(await a.getByRole('radio', { name: /^Viewer/ }).isChecked())
  await a.route(
    '**/api/v1/guest/role/viewer',
    async (route) => {
      await new Promise((resolve) => setTimeout(resolve, 300))
      await route.fulfill({ status: 503, json: {} })
    },
    { times: 1 },
  )
  await a.keyboard.press('Tab')
  await a.keyboard.press('Enter')
  await a
    .getByRole('dialog')
    .getByText(/Service unavailable/)
    .waitFor()
  await button(a, 'Apply role').click()
  await a.getByRole('dialog').waitFor({ state: 'hidden' })
  await zoom.evaluate((el) => el.remove())
  await a.setViewportSize({ width: 1440, height: 960 })
  console.log(
    'PASS keyboard role selection, zoom and retry after unavailable switch',
  )
  await a.reload()
  await a
    .getByRole('button', { name: 'Switch demo role, Viewer', exact: true })
    .waitFor()
  await a.getByRole('link', { name: '10482', exact: true }).waitFor()
  assert.equal(await create.count(), 0)
  await selectRole('Operations')
  await create.waitFor()
  await selectRole('Guided')
  await a
    .getByRole('button', { name: 'Switch demo role, Guided · Operations' })
    .waitFor()
  await create.click()
  await a.keyboard.press('Escape')
  assert.ok(await create.evaluate((el) => el.matches(':focus')))
  await a.keyboard.press('Enter')
  await shot(a, 'create')
  const keys = []
  await a.route('**/api/v1/guest/payments', async (route) => {
    keys.push(route.request().headers()['idempotency-key'])
    if (keys.length === 1) return route.fulfill({ status: 503, json: {} })
    await new Promise((resolve) => setTimeout(resolve, 400))
    await route.continue()
  })
  const simulate = button(a, 'Simulate ₹1,200.00')
  await simulate.click()
  await a
    .getByText(/Service unavailable/)
    .first()
    .waitFor()
  await simulate.evaluate((el) => {
    el.click()
    el.click()
  })
  await refund.waitFor()
  assert.equal(keys.length, 2)
  assert.ok(keys[0] && keys[0] === keys[1])
  await a
    .getByText(/VISIT-/)
    .first()
    .waitFor()
  await a.setViewportSize({ width: 390, height: 844 })
  await a.emulateMedia({ reducedMotion: 'reduce' })
  await a
    .getByRole('button', { name: 'Switch demo role, Guided · Finance' })
    .waitFor()
  const paymentUrl = a.url()
  await role.click()
  await shot(a, 'roles-mobile')
  await a.keyboard.press('Escape')
  await selectRole('Operations')
  await refund.waitFor({ state: 'hidden' })
  await selectRole('Finance')
  assert.equal(a.url(), paymentUrl)
  await refund.click()
  await shot(a, 'refund')
  await button(a, 'Confirm refund of ₹1,200.00').click()
  await a.getByText('Succeeded', { exact: true }).first().waitFor()
  await a.reload()
  await a.getByText('Succeeded', { exact: true }).first().waitFor()
  assert.equal(await refund.count(), 0)
  await a.setViewportSize({ width: 1440, height: 960 })
  await selectRole('Guided')
  const read = async (path) => {
    const response = await a.request.get(origin + '/api/v1/' + path)
    assert.equal(response.status(), 200, path)
    return response.json()
  }
  const mine = await read('overview?source=mine')
  assert.equal(mine.payments.capturedPaise, '120000')
  assert.equal(mine.payments.refundedPaise, '120000')
  const baseline = await read('overview?source=preloaded')
  assert.equal(
    baseline.payments.netExpectedPaise,
    mine.payments.netExpectedPaise,
  )
  assert.equal(baseline.unexplainedPaise, mine.unexplainedPaise)
  assert.equal(
    (await read('payments?source=preloaded&status=FAILED')).items.length,
    2,
  )
  const page1 = await read('payments?source=preloaded&limit=1')
  assert.ok(page1.nextCursor)
  const page2 = await read(
    'payments?source=preloaded&limit=1&cursor=' + page1.nextCursor,
  )
  assert.notEqual(page1.items[0].paymentId, page2.items[0].paymentId)
  assert.equal((await read('payments?source=simulator')).items.length, 0)
  await a.goto(origin + '/payments?source=simulator')
  await a.getByText('No payments in this selection').first().waitFor()
  await a.goto(origin + '/experiments')
  await a.locator('[name=preset]').selectOption('Decline all')
  await a.locator('[name=gateway]').selectOption('MOCK_STRIPE')
  await a.locator('[name=count]').selectOption('1')
  await button(a, 'Run experiment').click()
  await a.getByText('No capture required').waitFor()
  await selectRole('Viewer')
  await a.getByText('Choose Guided or Operations to run experiments.').waitFor()
  assert.equal((await read('guest/experiments')).canRun, false)
  await selectRole('Guided')
  assert.equal((await read('guest/experiments')).remaining, 4)
  assert.equal((await read('payments?source=simulator')).items.length, 1)
  assert.equal((await read('payments?source=mine')).items.length, 1)
  assert.equal((await read('payments?source=preloaded')).items.length, 13)
  await a.goto(origin + '/overview')
  const source = a.getByLabel('Payment source', { exact: true })
  await a.setViewportSize({ width: 768, height: 940 })
  const enlarged = await a.addStyleTag({
    content: 'html{font-size:200% !important}',
  })
  await source.focus()
  await a.keyboard.press('ArrowDown')
  await a.keyboard.press('Enter')
  await a.getByRole('link', { name: 'View 13 attempts' }).waitFor()
  await shot(a, 'source-zoom')
  await enlarged.evaluate((el) => el.remove())
  await a.setViewportSize({ width: 1440, height: 960 })
  await source.selectOption('preloaded')
  await a.getByRole('link', { name: 'View 13 attempts' }).waitFor()
  await source.selectOption('mine')
  const drill = a.getByRole('link', { name: 'View 1 attempt', exact: true })
  await drill.waitFor()
  await shot(a, 'sources')
  await a.setViewportSize({ width: 390, height: 844 })
  await shot(a, 'sources-phone')
  await drill.click()
  await a.getByRole('heading', { name: 'Payments', exact: true }).waitFor()
  await a.locator('a.order-ref').first().waitFor()
  assert.equal(await source.inputValue(), 'mine')
  assert.equal(await a.locator('a.order-ref').count(), 1)
  await a.locator('a.order-ref').first().click()
  await a.getByRole('link', { name: 'Back to Payments' }).click()
  assert.equal(await source.inputValue(), 'mine')
  await source.selectOption('simulator')
  await button(a, 'Apply').click()
  await a
    .locator('a.order-ref')
    .filter({ hasText: /BURST-/ })
    .waitFor()
  await shot(a, 'source-list')
  await a.setViewportSize({ width: 1440, height: 960 })
  console.log(
    'PASS source counts, cursor, shared settlement, refunds, real simulator and drill-down',
  )
  await a.goto(origin + '/payments')
  await create.click()
  await a.getByRole('dialog').getByText('4', { exact: true }).waitFor()
  await a.keyboard.press('Escape')
  console.log(
    'PASS guest payment retry, duplicate clicks, full refund and visit allowance',
  )
  await a.unroute('**/api/v1/guest/payments')
  for (let i = 0; i < 3; i++) {
    await create.click()
    await simulate.click()
    await a
      .getByRole('heading', { name: /VISIT-/ })
      .first()
      .waitFor()
    await a.goto(origin + '/payments')
  }
  await create.click()
  let receipt
  await a.route(
    '**/api/v1/guest/payments',
    async (route) => {
      const accepted = await route.fetch()
      assert.equal(accepted.status(), 202)
      receipt = (await accepted.json()).paymentId
      await route.fulfill({ status: 503, json: {} })
    },
    { times: 1 },
  )
  await simulate.click()
  await a
    .getByText(/Service unavailable/)
    .first()
    .waitFor()
  await a.getByRole('dialog').getByText('0', { exact: true }).waitFor()
  await simulate.click()
  await a.waitForURL(origin + '/payments/' + receipt)
  await a.goto(origin + '/payments')
  await a.getByText('All five test payments used').waitFor()
  assert.equal(await create.count(), 0)
  console.log(
    'PASS final reservation survives polling and replays the same receipt after response loss',
  )
  await a.goto(origin + '/overview')
  const reset = button(a, 'Reset sandbox')
  await reset.focus()
  await a.keyboard.press('Enter')
  await shot(a, 'reset')
  await a.keyboard.press('Escape')
  assert.ok(await reset.evaluate((el) => el.matches(':focus')))
  await a.setViewportSize({ width: 390, height: 844 })
  await reset.click()
  await shot(a, 'reset-phone')
  await button(a, 'Reset and restore samples').evaluate((el) => {
    el.click()
    el.click()
  })
  await a.getByText(/Restoring the sample/).waitFor()
  await a.reload()
  await a.getByText(/Restoring the sample/).waitFor()
  await a.setViewportSize({ width: 1440, height: 960 })
  await a.getByText('Reset used for this visit').waitFor({ timeout: 180000 })
  await ready(a)
  assert.equal((await read('payments?source=mine')).items.length, 0)
  assert.equal((await read('payments?source=simulator')).items.length, 0)
  assert.equal((await read('payments')).guestRemaining, 0)
  assert.deepEqual(await read('guest/experiments'), {
    remaining: 4,
    canRun: true,
    runs: [],
  })
  assert.equal(
    (await a.request.get(origin + '/api/v1/payments/' + receipt)).status(),
    404,
  )
  console.log(
    'PASS reset, reload during rebuild, restored ledger, no stale payments, retained quota',
  )
  await button(a, 'Sign out').click()
  await enter(a).waitFor()
  assert.equal((await a.request.get(origin + '/api/v1/overview')).status(), 401)
  assert.deepEqual(errors, [])
  console.log(
    'PASS refresh, busy visitor preview, private payment detail, sign-out and revocation',
  )
  const until = Date.now() + 150000
  while (slot.state !== 'ready' && Date.now() < until) {
    assert.notEqual(slot.state, 'blocked')
    await new Promise((resolve) => setTimeout(resolve, 250))
  }
  assert.equal(slot.state, 'ready')
  await b.setViewportSize({ width: 390, height: 844 })
  time = 0
  await b.goto(origin + '/overview')
  await enter(b).click()
  await ready(b)
  let inputs = 0
  b.on('request', (req) => {
    if (req.url() === origin + '/api/v1/guest/activity') inputs++
  })
  time = 580000
  const idle = b.getByText(/due to inactivity/)
  await idle.waitFor()
  await shot(b, 'idle')
  await b.evaluate(() =>
    globalThis.window.dispatchEvent(new globalThis.KeyboardEvent('keydown')),
  )
  assert.equal(inputs, 0)
  const renewed = b.waitForResponse(
    (r) => r.url() === origin + '/api/v1/guest/activity',
  )
  await b.keyboard.press('Shift')
  assert.equal((await renewed).status(), 204)
  await idle.waitFor({ state: 'hidden' })
  time = 610000
  const wheel = b.waitForResponse(
    (r) => r.url() === origin + '/api/v1/guest/activity',
  )
  await b.mouse.wheel(0, 1)
  assert.equal((await wheel).status(), 204)
  time = 1150000
  await b.setViewportSize({ width: 768, height: 940 })
  await b.addStyleTag({ content: 'html {font-size:200% !important}' })
  await b.getByText(/20-minute visit ends/).waitFor()
  await shot(b, 'cap')
  time = 1200000
  await enter(b).waitFor()
  await b.getByText(/Your previous visit has ended/).waitFor()
  assert.equal((await b.request.get(origin + '/api/v1/overview')).status(), 401)
  assert.equal(await b.getByText('Settlement position').count(), 0)
  assert.deepEqual(errors, [])
  console.log(
    'PASS idle warning, trusted activity renewal, absolute warning, automatic expiry and stale cookie rejection',
  )
} catch (e) {
  console.error(await a?.locator('body').innerText())
  throw e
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
