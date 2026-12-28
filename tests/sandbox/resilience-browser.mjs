import { chromium } from 'playwright'
import { execFileSync } from 'node:child_process'
import { once } from 'node:events'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import assert from 'node:assert/strict'
import { gateway } from '../../infra/sandbox/guest.mjs'
import { edge } from '../../infra/sandbox/edge.mjs'
import { freePort } from '../../infra/sandbox/docker.mjs'

const socket =
  process.platform === 'win32'
    ? '\\\\.\\pipe\\rp-' + crypto.randomUUID()
    : join(tmpdir(), 'rp-' + crypto.randomUUID())
const port = Number(await freePort())
const origin = 'https://127.0.0.1:' + port
const openssl =
  process.env.OPENSSL_BIN ||
  (process.platform === 'win32'
    ? 'C:/Program Files/Git/usr/bin/openssl.exe'
    : 'openssl')
const pem = execFileSync(
  openssl,
  [
    'req',
    '-x509',
    '-newkey',
    'rsa:2048',
    '-nodes',
    '-days',
    '1',
    '-subj',
    '/CN=localhost',
    '-addext',
    'subjectAltName=IP:127.0.0.1',
    '-keyout',
    '-',
    '-out',
    '-',
  ],
  { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] },
)
const split = pem.indexOf('-----BEGIN CERTIFICATE')
let blocked = false
const outer = edge(
  origin,
  { key: pem.slice(0, split), cert: pem.slice(split) },
  socket,
  () => (blocked ? 'closed' : 'open'),
).listen(port, '127.0.0.1')
await once(outer, 'listening')
const guest = gateway({ state: 'occupied' }, origin)
const inner = guest.app.listen(socket)
await once(inner, 'listening')
const browser = await chromium.launch({
  channel: process.platform === 'win32' ? 'chrome' : undefined,
})
const errors = []
try {
  for (const width of [390, 768, 1440]) {
    const page = await browser.newPage({
      ignoreHTTPSErrors: true,
      viewport: { width, height: 900 },
      reducedMotion: 'reduce',
    })
    page.on('pageerror', (error) => errors.push(error.message))
    page.setDefaultTimeout(12000)
    await page.goto(origin + '/overview')
    const button = (name) => page.getByRole('button', { name, exact: true })
    await button('Enter sandbox').focus()
    if (width === 390)
      await page.addStyleTag({ content: 'html{font-size:200%}' })
    await page.keyboard.press('Enter')
    await page.getByText(/Queue position 1/).waitFor()
    await button('Leave queue').waitFor()
    assert.equal(guest.status().waiting, 1)
    assert.ok(
      await page.evaluate(
        () =>
          globalThis.document.documentElement.scrollWidth <=
          globalThis.innerWidth,
      ),
    )
    if (width === 768) {
      const poll = await page.waitForResponse(
        (r) => r.url() === origin + '/api/v1/guest',
        { timeout: 35000 },
      )
      assert.equal(poll.status(), 202)
      assert.equal(guest.status().waiting, 1)
    }
    await button('Leave queue').focus()
    await page.keyboard.press('Enter')
    await page.getByText('You left the queue.').waitFor()
    assert.equal(guest.status().waiting, 0)
    assert.ok(
      await button('Try again').evaluate(
        (el) => el === globalThis.document.activeElement,
      ),
    )
    await page.close()
    console.log('PASS queue, keyboard, focus and width', width)
  }
  blocked = true
  const probe = await browser.newPage({ ignoreHTTPSErrors: true })
  assert.equal(
    (await probe.request.get(origin + '/api/v1/sessions/current')).status(),
    503,
  )
  await probe.goto(origin + '/overview')
  await probe.locator('header').getByText('Sandbox offline').waitFor()
  await probe.close()
  console.log('PASS independent cutoff while supervisor is running')
  blocked = false
  await new Promise((resolve) => inner.close(resolve))
  for (const width of [390, 1440]) {
    const page = await browser.newPage({
      ignoreHTTPSErrors: true,
      viewport: { width, height: 900 },
      reducedMotion: 'reduce',
    })
    page.setDefaultTimeout(10000)
    page.on('pageerror', (error) => errors.push(error.message))
    await page.goto(origin + '/overview')
    await page.locator('header').getByText('Sandbox offline').waitFor()
    assert.equal(await page.locator('a[href="/overview"]').count(), 0)
    assert.ok(
      await page.evaluate(
        () =>
          globalThis.document.documentElement.scrollWidth <=
          globalThis.innerWidth,
      ),
    )
    await page
      .getByRole('button', { name: /Open case/ })
      .first()
      .click()
    await page.getByRole('dialog').waitFor()
    assert.equal(
      (await page.request.get(origin + '/api/v1/sessions/current')).status(),
      503,
    )
    await page.close()
    console.log('PASS story and case with supervisor stopped', width)
  }
  assert.deepEqual(errors, [])
} finally {
  await browser.close()
  outer.close()
  if (inner.listening) inner.close()
  guest.close()
}
