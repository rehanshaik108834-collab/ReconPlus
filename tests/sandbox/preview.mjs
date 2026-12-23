import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { chromium } from 'playwright'
import { localDriver } from '../../infra/sandbox/docker.mjs'
import { SandboxSlot } from '../../infra/sandbox/slot.mjs'

const driver = localDriver({ test: true })
const create = driver.create
let environment
driver.create = async () => {
  environment = await create()
  return environment
}
const slot = new SandboxSlot(driver)
let browser
try {
  await slot.start()
  const lease = await slot.claim()
  assert.ok(slot.owns(lease))
  await assert.rejects(driver.seed(environment), /requires an empty generation/)
  console.log('PASS duplicate seeding refused')
  browser = await chromium.launch({
    channel:
      process.env.BROWSER_CHANNEL ||
      (process.platform === 'win32' ? 'chrome' : undefined),
  })
  const page = await browser.newPage({ viewport: { width: 1440, height: 960 } })
  const errors = []
  page.on('pageerror', (e) => errors.push(e.message))
  await page.goto(lease.origin + '/overview')
  await page.getByLabel('Username', { exact: true }).fill('viewer')
  await page
    .getByLabel('Password', { exact: true })
    .fill(await readFile(join(environment.secrets, 'ops_viewer'), 'utf8'))
  await page.getByRole('button', { name: 'Sign in', exact: true }).click()
  const see = (text) => page.getByText(text, { exact: true }).first().waitFor()
  await see('Payment status')
  await see('₹15,223.70')
  await see('₹15,223.69')
  await page.evaluate(() => globalThis.document.fonts.ready)
  const shot = async (name) => {
    assert.ok(
      await page.evaluate(
        () =>
          globalThis.document.documentElement.scrollWidth <=
          globalThis.innerWidth,
      ),
    )
    if (process.env.UI_SHOTS === '1')
      await page.screenshot({
        path: 'docs/console/seed-' + name + '.png',
        animations: 'disabled',
      })
  }
  await page.mouse.move(12, 12)
  await see('13 attempts')
  await shot('overview')
  await page.goto(lease.origin + '/payments')
  const link = (name) => page.getByRole('link', { name, exact: true })
  await link('10482').waitFor()
  assert.equal(await page.locator('.order-ref').count(), 13)
  await link('10482').click()
  await see('Settlement movements')
  await see('₹1,200.00')
  await page.setViewportSize({ width: 390, height: 844 })
  await page.goto(lease.origin + '/exceptions')
  await link('Bank amount').click()
  await page.locator('main .figures dd').filter({ hasText: '−₹0.01' }).waitFor()
  assert.deepEqual(await page.locator('main .figures dd').allTextContents(), [
    '₹1,171.68',
    '₹1,171.67',
    '−₹0.01',
  ])
  await shot('case')
  assert.deepEqual(errors, [])
  console.log(
    'PASS seeded dashboard, payments, desktop and mobile case evidence',
  )
} finally {
  try {
    await browser?.close()
  } finally {
    await slot.stop()
  }
}
