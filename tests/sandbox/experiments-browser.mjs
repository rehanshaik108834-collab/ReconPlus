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
    await page.evaluate(() => {
      globalThis.scrollTo(0, 0)
      return globalThis.document.fonts.ready
    })
    if (['desktop', 'phone', 'zoom'].includes(name)) {
      const widths = await page
        .locator('.lab-compare tbody tr')
        .first()
        .locator('td')
        .evaluateAll((cells) =>
          cells.map((c) => c.getBoundingClientRect().toJSON()),
        )
      assert.equal(widths.length, 2)
      assert.equal(widths[0].y, widths[1].y)
      assert.ok(widths[1].x >= widths[0].right - 1)
      assert.ok(
        await page
          .locator('.lab-compare caption')
          .evaluate((el) => el.clientWidth > 250),
      )
    }
    assert.ok(
      await page.evaluate(
        () =>
          globalThis.document.documentElement.scrollWidth <=
          globalThis.innerWidth,
      ),
    )
    if (process.env.UI_SHOTS === '1')
      await page.screenshot({
        path: 'docs/console/lab-' + name + '.png',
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
  const history = () => read('guest/experiments')
  const run = button('Run experiment')
  const preset = page.locator('[name=preset]')
  await page.getByRole('link', { name: 'Chaos simulator' }).click()
  await see('No experiments yet')
  await shot('empty')
  const jump = button('View run history')
  assert.equal(await page.locator('.lab-jump').count(), 0)
  await page.locator('[name=decline]').fill('101')
  await run.click()
  assert.equal((await history()).remaining, 5)
  await preset.selectOption('Normal processing')
  await service('stop', 'ledger-events')
  try {
    await page.route(
      '**/api/v1/guest/experiments',
      async (route) => {
        if (route.request().method() !== 'POST') return route.continue()
        const result = await route.fetch()
        assert.equal(result.status(), 202)
        await sleep(500)
        await route.fulfill({ status: 503, json: {} })
      },
      { times: 1 },
    )
    await run.evaluate((el) => {
      el.click()
      el.click()
    })
    await see('Service unavailable. Please retry.')
    await button('Retry experiment').click()
    await see('Payments finished. The ledger is still posting captures.')
    await shot('posting')
    assert.equal((await history()).remaining, 4)
  } finally {
    await service('start', 'ledger-events')
  }
  await see('3 of 3 posted')
  const baseline = (await history()).runs[0]
  assert.ok(baseline.complete)
  assert.equal(
    (await read('overview?source=simulator')).payments.capturedPaise,
    '30822',
  )
  console.log(
    'PASS validation, rapid clicks, ambiguous submission retry, payment completion before ledger and dashboard total',
  )
  await preset.selectOption('Decline all')
  await run.focus()
  await page.keyboard.press('Enter')
  await see('No capture required')
  await page.locator('[name=compare]').selectOption(baseline.id)
  await see('Settings & outcomes')
  await page.reload()
  await see('Settings & outcomes')
  await shot('desktop')
  assert.equal(await jump.isVisible(), false)
  const checkJump = async () => {
    await jump.focus()
    await page.keyboard.press('Enter')
    assert.equal(await page.locator('.lab-history:focus').count(), 1)
    assert.equal((await history()).remaining, 3)
  }
  await page.setViewportSize({ width: 390, height: 844 })
  await shot('phone')
  await checkJump()
  await page.setViewportSize({ width: 768, height: 940 })
  await page.addStyleTag({ content: 'html{font-size:200%!important}' })
  await shot('zoom')
  await checkJump()
  await page.locator('.lab-results li a').first().click()
  await page.getByRole('link', { name: 'Back to Experiments' }).click()
  await see('Settings & outcomes')
  await page.setViewportSize({ width: 1440, height: 960 })
  await page.reload()
  await preset.selectOption('Duplicate callbacks')
  await page.locator('[name=gateway]').selectOption('MOCK_STRIPE')
  await page.locator('[name=count]').selectOption('1')
  await page.locator('[name=delay]').fill('5')
  await page.locator('[name=reorder]').check()
  await run.click()
  await see('Running · 0 of 1 finished')
  await see('1 of 1 posted')
  const saved = await history()
  assert.deepEqual(saved.runs[0], baseline)
  assert.equal(saved.runs[2].input.copies, 2)
  assert.equal(saved.runs[2].input.reorder, true)
  assert.equal(saved.remaining, 2)
  assert.equal((await read('payments?source=simulator')).items.length, 7)
  assert.equal((await read('payments?source=mine')).items.length, 0)
  assert.equal((await read('payments')).guestRemaining, 5)
  assert.equal(
    (await read('overview?source=simulator')).payments.capturedPaise,
    '40959',
  )
  await page.getByRole('link', { name: 'Simulator overview' }).click()
  await page.getByText('₹409.59', { exact: true }).first().waitFor()
  console.log(
    'PASS presets, custom scenario, immutable history, comparison after reload, payment detail and filtered totals',
  )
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
