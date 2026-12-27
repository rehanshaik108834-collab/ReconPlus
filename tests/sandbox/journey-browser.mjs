import assert from 'node:assert/strict'
import { once } from 'node:events'
import { chromium } from 'playwright'
import { gateway } from '../../infra/sandbox/guest.mjs'
import { restrictServer } from '../../infra/sandbox/limits.mjs'
import { freePort, localDriver } from '../../infra/sandbox/docker.mjs'
import { SandboxSlot } from '../../infra/sandbox/slot.mjs'
const port = Number(await freePort())
const origin = 'http://127.0.0.1:' + port
const slot = new SandboxSlot(localDriver({ test: true }))
const guest = gateway(slot, origin)
const server = guest.app.listen(port, '127.0.0.1')
restrictServer(server)
let browser, page
try {
  if (!server.listening) await once(server, 'listening')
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
        path: 'docs/console/journey-' + name + '.png',
        animations: 'disabled',
        fullPage: true,
      })
  }
  const read = async (path) => {
    const result = await page.request.get(origin + '/api/v1/' + path)
    assert.equal(result.status(), 200)
    return result.json()
  }
  await page.goto(origin + '/overview')
  await button('Enter sandbox').click()
  const link = (name) => page.getByRole('link', { name, exact: true })
  const enter = () =>
    page.locator('main').getByRole('link', { name: 'Guided journey' }).click()
  const role = page.getByRole('button', { name: /Switch demo role/ })
  async function choose(name) {
    await role.click()
    await page.getByRole('radio', { name: new RegExp('^' + name) }).check()
    await button('Apply role').click()
  }
  await enter()
  const pay = button('Pay ₹1,200.00 with test UPI')
  await pay.waitFor()
  await role.click()
  await page.keyboard.press('Escape')
  await page.locator('button[aria-label*="Switch demo role"]:focus').waitFor()
  await choose('Viewer')
  await see('Choose Guided or Operations in the role menu to continue.')
  assert.equal(await pay.count(), 0)
  await choose('Guided')
  let paid = 0
  await page.route('**/guest/journey/checkout', async (route) => {
    paid++
    await new Promise((resolve) => setTimeout(resolve, 450))
    await route.continue()
  })
  await pay.evaluate((el) => {
    el.click()
    el.click()
  })
  await link('Engineering view').click()
  await button('Switch demo role, Guided · Engineering').waitFor()
  await link('Back to Journey').click()
  await see('Payment recovered')
  assert.equal(paid, 1)
  await button('Switch demo role, Guided · Finance').waitFor()
  await link('Leave guide').click()
  await enter()
  await page.reload()
  await see('Payment recovered')
  await choose('Operations')
  await see('Choose Guided or Finance in the role menu to continue.')
  await choose('Finance')
  await page.route(
    '**/guest/journey/refund',
    async (route) => {
      const accepted = await route.fetch()
      assert.equal(accepted.status(), 202)
      await route.fulfill({ status: 503, json: {} })
    },
    { times: 1 },
  )
  await button('Refund ₹0.01').click()
  await see('One paisa returned')
  assert.equal(await page.locator('.journey [role=alert]').count(), 0)
  await page.locator('.journey-books summary').last().click()
  await page
    .locator('.journey-books details[open] .press-line')
    .first()
    .waitFor()
  await choose('Guided')
  await button('Compare statements').click()
  await see('Payout held')
  for (const [name, width] of [
    ['desktop', 1440],
    ['phone', 390],
    ['zoom', 768],
  ]) {
    await page.setViewportSize({ width, height: 900 })
    await page.evaluate(
      (size) => {
        globalThis.document.documentElement.style.fontSize = size
        globalThis.scrollTo(0, 0)
      },
      width === 768 ? '200%' : '',
    )
    await shot(name)
  }
  await page.setViewportSize({ width: 1440, height: 960 })
  await page.evaluate(() => {
    globalThis.document.documentElement.style.fontSize = ''
  })
  await link('Inspect case').click()
  await link('Back to Journey').click()
  for (const label of ['Held run', 'Inspect payout', 'View payment']) {
    await link(label).click()
    await link('Back to Journey').click()
  }
  await button('Apply corrected report').click()
  await see('Payout reconciled')
  const before = await read('guest/journey')
  assert.equal(before.journals.length, 5)
  await button('Rerun reconciliation').click()
  await see('No extra postings')
  assert.deepEqual((await read('guest/journey')).journals, before.journals)
  console.log(
    'PASS guided roles, resume, ledger, case, responsive layouts and replay',
  )
  await link('View my activity').click()
  await button('Reset sandbox').click()
  await button('Reset and restore samples').click()
  await page.getByText('Reset used for this visit').waitFor({ timeout: 180000 })
  assert.equal((await read('guest/journey')).step, 'checkout')
  await enter()
  await pay.waitFor()
  assert.deepEqual(errors, [])
  console.log('PASS fresh guide after sandbox reset')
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
