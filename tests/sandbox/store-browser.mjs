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
        path: 'docs/console/store-' + name + '.png',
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
  await page.getByRole('link', { name: 'Visit store' }).click()
  await see('Fold & Field')
  await button('Details for First Light').focus()
  await page.keyboard.press('Enter')
  await page.keyboard.press('Escape')
  assert.ok(
    await button('Details for First Light').evaluate((el) =>
      el.matches(':focus'),
    ),
  )
  await button('Add to cart, First Light').click()
  await button('Add to cart, High Tide').click()
  await button('Add one High Tide').click()
  await button('Remove one High Tide').click()
  await shot('desktop')
  await page.reload()
  await button('Pay ₹2,050.00').waitFor()
  await page.setViewportSize({ width: 390, height: 844 })
  await shot('phone')
  await page.getByLabel('Test payment method').selectOption('decline')
  await page.route(
    '**/api/v1/guest/checkout',
    async (route) => {
      await new Promise((resolve) => setTimeout(resolve, 500))
      await route.continue()
    },
    { times: 1 },
  )
  await button('Pay ₹2,050.00').evaluate((el) => {
    el.click()
    el.click()
  })
  await see('Payment declined')
  const first = (await read('guest/store')).receipts
  assert.equal(first.length, 1)
  await page.reload()
  await button('Retry with UPI').click()
  await see('Payment received')
  const shop = await read('guest/store')
  assert.equal(shop.remaining, 3)
  assert.equal(shop.receipts[1].orderRef, first[0].orderRef)
  assert.notEqual(shop.receipts[1].paymentId, first[0].paymentId)
  await shot('receipt')
  await page.getByRole('link', { name: 'View in Payments' }).click()
  await see(first[0].orderRef)
  await button('Refund test payment').click()
  await button('Confirm refund of ₹2,050.00').click()
  await see('Succeeded')
  await page.getByRole('link', { name: 'Back to Store' }).click()
  await see('Payment refunded')
  console.log(
    'PASS cart refresh, declined card, same-order UPI recovery, dashboard and exact full refund',
  )
  await page.goto(origin + '/store')
  await page.setViewportSize({ width: 768, height: 940 })
  const zoom = await page.addStyleTag({
    content: 'html{font-size:200% !important}',
  })
  await button('Add to cart, Stepwell').click()
  await shot('zoom')
  await zoom.evaluate((el) => el.remove())
  await page.getByLabel('Test payment method').selectOption('card')
  let captured
  await page.route(
    '**/api/v1/guest/checkout',
    async (route) => {
      const response = await route.fetch()
      assert.equal(response.status(), 202)
      captured = (await response.json()).paymentId
      await route.fulfill({ status: 503, json: {} })
    },
    { times: 1 },
  )
  await button('Pay ₹650.00').click()
  await see('Service unavailable. Please retry.')
  await page.reload()
  await button('Retry payment').click()
  await see('Payment received')
  assert.equal(new URL(page.url()).searchParams.get('receipt'), captured)
  assert.equal((await read('guest/store')).remaining, 2)
  assert.equal((await read('payments?source=mine')).items.length, 3)
  await button('Back to shop').click()
  await button('Details for First Light').click()
  await button('Add to cart · ₹1,200.00').click()
  await button('Pay ₹1,200.00').click()
  await see('Payment received')
  assert.equal((await read('guest/store')).remaining, 1)
  assert.deepEqual(errors, [])
  console.log(
    'PASS card payment, lost response, reload and single receipt recovery across 390/768/1440 widths',
  )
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
