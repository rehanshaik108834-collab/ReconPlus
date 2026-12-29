import { execFileSync } from 'node:child_process'
import { chromium } from 'playwright'
import { io } from 'socket.io-client'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { randomUUID } from 'node:crypto'
import { setTimeout as delay } from 'node:timers/promises'
const origin = 'http://127.0.0.1:' + process.env.OPS_PORT
const secret = (name) => readFileSync('.secrets/' + name, 'utf8')
const browser = await chromium.launch({
  channel:
    process.env.BROWSER_CHANNEL ||
    (process.platform === 'win32' ? 'chrome' : undefined),
  headless: true,
})
const page = await browser.newPage({ viewport: { width: 1440, height: 960 } })
const errors = []
page.on('pageerror', (err) => errors.push(err.message))
page.setDefaultTimeout(25000)
const button = (name) => page.getByRole('button', { name, exact: true })
const field = (name) => page.getByLabel(name, { exact: true })
const see = (text) => page.getByText(text, { exact: true }).first().waitFor()
const visit = async (path) => {
  await page.goto(origin + path, { waitUntil: 'domcontentloaded' })
  await page
    .locator(
      'h1:visible, .empty a:visible, input[name="username"]:visible, input[type="password"]:visible',
    )
    .first()
    .waitFor()
}
async function checkTypography() {
  const metric = page.locator('.metric strong').first()
  const read = () =>
    metric.evaluate((el) => {
      const style = globalThis.getComputedStyle(el)
      return {
        size: parseFloat(style.fontSize),
        digits: style.fontVariantNumeric,
      }
    })
  const before = await read()
  assert.match(before.digits, /tabular-nums/)
  await page.emulateMedia({ reducedMotion: 'reduce' })
  const zoom = await page.addStyleTag({
    content: 'html {font-size:200% !important}',
  })
  try {
    await checkWidth()
    assert.ok(
      (await read()).size > before.size,
      'Text zoom must enlarge amounts',
    )
  } finally {
    await zoom.evaluate((el) => el.remove())
    await page.emulateMedia({ reducedMotion: 'no-preference' })
  }
  await field('Activity period').focus()
  await page.keyboard.press('Tab')
  assert.ok(
    await page
      .locator(':focus-visible')
      .evaluate(
        (el) => globalThis.getComputedStyle(el).outlineStyle !== 'none',
      ),
    'Keyboard focus needs a visible outline',
  )
}
async function checkWidth() {
  assert.ok(
    await page.evaluate(
      () =>
        globalThis.document.documentElement.scrollWidth <=
        globalThis.innerWidth,
    ),
    page.url() + ' overflows',
  )
}
async function login(role) {
  await visit('/overview')
  await field('Username').fill(role)
  await field('Password').fill(secret('ops_' + role))
  await button('Sign in').click()
  await see('Recent payments')
  await see('Payment status')
  await page.evaluate(() => globalThis.document.fonts.ready)
}
async function logout() {
  await button('Sign out').click()
  await button('Sign in').waitFor()
}
async function pay(i) {
  const url = origin + '/api/v1/payments'
  const authorization = 'Bearer ' + secret('merchant_token')
  const orderRef = 'INV-' + randomUUID().slice(0, 8).toUpperCase()
  const body = JSON.stringify({
    gateway: i % 2 ? 'MOCK_STRIPE' : 'MOCK_RAZORPAY',
    orderRef,
    amountPaise: String(105000 + i * 23400),
    currency: 'INR',
  })
  const res = await fetch(url, {
    method: 'POST',
    headers: {
      authorization,
      'idempotency-key': randomUUID(),
      'content-type': 'application/json',
    },
    body,
  })
  assert.equal(res.status, 202)
  const { paymentId } = await res.json()
  for (let attempt = 0; attempt < 80; attempt++) {
    const r = await fetch(url + '/' + paymentId, {
      headers: { authorization, connection: 'close' },
    })
    const payment = await r.json()
    if (payment.status === 'CAPTURED') return payment
    await delay(300)
  }
  throw Error('Capture not received')
}
async function shot(name) {
  if (process.env.UI_SHOTS)
    await page.screenshot({
      animations: 'disabled',
      path: 'docs/console/' + name + '.png',
    })
}
async function verifyOverview() {
  const endpoint = '**/api/v1/overview?*'
  let state = 'mixed'
  await page.route(endpoint, async (route) => {
    const date = new URL(route.request().url()).searchParams.get('from')
    const day = new Date(Date.parse(date) + 19800000).toISOString().slice(0, 10)
    const payments = {
      activity:
        state === 'empty'
          ? []
          : [
              {
                day,
                captured: 1,
                pending: 2,
                failed: 1,
                amountPaise: '120000',
              },
            ],
      netExpectedPaise: '117168',
      capturedPaise: state === 'empty' ? '0' : '120000',
      pending: '2',
      oldestPendingAt: null,
      refundedPaise: '0',
      recoveries: '0',
    }
    await route.fulfill({
      json: {
        asOf: new Date().toISOString(),
        partial: state === 'missing',
        payments: state === 'missing' ? null : payments,
        unexplainedPaise: state === 'missing' ? null : '1',
        ledger: {
          bankReceivedPaise: '117167',
          outstandingPaise: '0',
          unallocatedPaise: '0',
          driftPaise: '0',
          balanced: true,
        },
        intake: { duplicates: '0', conflicts: '0' },
      },
    })
  })
  try {
    await visit('/overview?days=14')
    await see('Payment status')
    await see('₹0.01')
    await page.getByText('How the balance is calculated').click()
    await see('Review exceptions →')
    await button('Amount').click()
    await page.getByRole('button', { name: 'Amount', pressed: true }).waitFor()
    const bars = page.locator('.day-bars button')
    assert.equal(await bars.count(), 14)
    await bars.first().focus()
    await page.keyboard.press('Enter')
    const inspect = field('Inspect day')
    await page.locator('.day-bars button[aria-pressed=true]').waitFor()
    const selected = await inspect.inputValue()
    assert.equal(new URL(page.url()).searchParams.get('date'), selected)
    assert.match(selected, /^\d{4}-\d{2}-\d{2}$/)
    assert.equal(
      await page.locator('.activity-readout strong').innerText(),
      '₹1,200.00',
    )
    const open = page.locator('.breakdown a').filter({ hasText: 'Open' })
    assert.match(await open.innerText(), /50\.0%/)
    await open.click()
    await page.getByRole('main', { name: 'Payments', exact: true }).waitFor()
    const url = new URL(page.url())
    assert.deepEqual(Object.fromEntries(url.searchParams), {
      from: selected,
      to: selected,
      status: 'OPEN',
    })
    await page.goBack()
    await see('Payment status')
    assert.equal(await inspect.inputValue(), selected)
    assert.equal(await button('Amount').getAttribute('aria-pressed'), 'true')
    await field('Activity period').selectOption('30')
    await bars.nth(29).waitFor()
    assert.equal(await inspect.inputValue(), '')
    await checkWidth()
    await button('Count').click()
    await page.getByRole('button', { name: 'Count', pressed: true }).waitFor()
    await inspect.selectOption({ index: 2 })
    await see('View 0 attempts')
    state = 'empty'
    await visit('/overview')
    await see('No attempts in this period')
    state = 'missing'
    await visit('/overview')
    await see('Payment activity is unavailable.')
    assert.equal(await page.locator('.metric strong').last().innerText(), '—')
    assert.equal(await bars.count(), 0)
    console.log(
      'PASS exact settlement gap, period and measure changes, keyboard selection, dated status links, history, zero and partial overview',
    )
  } finally {
    await page.unroute(endpoint)
  }
}
async function verifyLive() {
  const project = process.env.CONSOLE_TEST_PROJECT
  assert.match(project, /^reconplus-console-[0-9a-f-]{36}$/)
  await page.locator('.sandbox:not(.polling)').waitFor()
  const { csrfToken } = await (
    await page.request.get(origin + '/api/v1/sessions/current')
  ).json()
  const session = (await page.context().cookies()).find(
    (c) => c.name === 'rp_session',
  )
  async function connect(proof, host, expected) {
    const client = io(origin, {
      forceNew: true,
      transports: ['websocket'],
      extraHeaders: { Origin: host, Cookie: 'rp_session=' + session.value },
      auth: { csrfToken: proof },
      reconnection: false,
      timeout: 5000,
    })
    const result = await new Promise((resolve) => {
      client.once('connect', () => resolve('connect'))
      client.once('connect_error', () => resolve('error'))
    })
    assert.equal(result, expected)
    return client
  }
  ;(await connect('bad', origin, 'error')).disconnect()
  ;(await connect(csrfToken, 'http://127.0.0.1:9999', 'error')).disconnect()
  const observer = await connect(csrfToken, origin, 'connect')
  const seen = []
  observer.on('changes', (batch) => seen.push(...batch))
  const charge = await pay(7)
  await page.getByRole('link', { name: charge.orderRef, exact: true }).waitFor()
  assert.ok(seen.some((h) => h.kind === 'payment' && h.id === charge.paymentId))
  for (const hint of seen) {
    assert.deepEqual(Object.keys(hint).sort(), [
      'id',
      'kind',
      'time',
      'version',
    ])
    assert.notEqual(hint.kind, 'ledger')
  }
  observer.disconnect()
  const worker = (action) =>
    execFileSync(
      'docker',
      ['compose', '-p', project, '--profile', 'demo', action, 'ops-events'],
      { timeout: 45000 },
    )
  worker('stop')
  await page.locator('.sandbox.polling').waitFor()
  const missed = await pay(9)
  await page.getByRole('link', { name: missed.orderRef, exact: true }).waitFor()
  worker('start')
  await page.locator('.sandbox:not(.polling)').waitFor()
  console.log(
    'PASS real-time updates, restricted hints, invalid origin/proof rejection, polling during worker outage and resynchronization',
  )
}
const picker = page.getByRole('combobox', { name: 'Theme', exact: true })
async function checkTheme(scheme) {
  await page.locator('html[data-theme="' + scheme + '"]').waitFor()
  const actual = await page.evaluate(() => {
    const doc = globalThis.document
    const style = globalThis.getComputedStyle(doc.documentElement)
    const meta = doc.querySelector('meta[name="theme-color"]').content
    const sample = doc.createElement('div')
    sample.style.backgroundColor = meta
    doc.body.append(sample)
    const match =
      globalThis.getComputedStyle(sample).backgroundColor ===
      style.backgroundColor
    sample.remove()
    return [style.colorScheme, match]
  })
  assert.deepEqual(actual, [scheme, true])
}
async function verifyThemes() {
  assert.equal(await picker.inputValue(), 'system')
  await page.emulateMedia({ colorScheme: 'dark' })
  await checkTheme('dark')
  assert.ok(
    await page
      .locator('.receipt dt')
      .first()
      .evaluate(
        (el) =>
          globalThis.getComputedStyle(el).color ===
          globalThis.getComputedStyle(el.closest('.receipt')).color,
      ),
  )
  await shot('login-dark')
  await picker.focus()
  await page.keyboard.press('Home')
  await page.keyboard.press('ArrowDown')
  await checkTheme('light')
  await visit('/overview')
  await checkTheme('light')
  assert.equal(await picker.inputValue(), 'light')
  await page.emulateMedia({ colorScheme: 'light' })
  await picker.selectOption('dark')
  await checkTheme('dark')
  await visit('/overview')
  await checkTheme('dark')
  await picker.selectOption('system')
  await checkTheme('light')
  const isolated = await browser.newPage({ colorScheme: 'dark' })
  try {
    await isolated.addInitScript(() =>
      Object.defineProperty(globalThis, 'localStorage', {
        get() {
          throw new Error('Storage disabled')
        },
      }),
    )
    await isolated.goto(origin + '/overview')
    await isolated.locator('html[data-theme="dark"]').waitFor()
    await isolated
      .getByRole('combobox', { name: 'Theme' })
      .selectOption('light')
    await isolated.locator('html[data-theme="light"]').waitFor()
  } finally {
    await isolated.close()
  }
  console.log(
    'PASS keyboard theme selection, system changes, reload, browser chrome and blocked storage',
  )
}
async function verifyStory() {
  const privateRequests = []
  const record = (req) => {
    if (/\/(api|socket\.io)\//.test(req.url())) privateRequests.push(req.url())
  }
  page.on('request', record)
  await visit('/')
  assert.equal(await page.locator('.motion, .play, .settlement').count(), 0)
  assert.equal(await page.locator('nav button').count(), 7)
  await page.keyboard.press('ArrowRight')
  await page.locator('article:nth-child(2)[aria-hidden="false"]').waitFor()
  await page.emulateMedia({ reducedMotion: 'reduce' })
  await page.locator('.journey.still').waitFor()
  for (const width of [390, 768, 1440]) {
    await page.setViewportSize({ width, height: width === 390 ? 844 : 960 })
    await button('ReconPlus').click()
    await page.locator('article:first-child[aria-hidden="false"]').waitFor()
    for (let index = 0; index < 6; index++) {
      await page.evaluate(
        (step) => globalThis.scrollTo(0, step * globalThis.innerHeight),
        index,
      )
      await page
        .locator('article:nth-child(' + (index + 1) + ')[aria-hidden="false"]')
        .waitFor()
      await checkWidth()
      assert.equal(await page.getByRole('article').count(), 1)
    }
  }
  await page.emulateMedia({ reducedMotion: 'no-preference' })
  const open = page.getByRole('button', { name: /Open case #10482/ })
  await open.click()
  const modal = page.getByRole('dialog')
  await modal.waitFor()
  assert.deepEqual(await modal.locator('dd').allTextContents(), [
    '₹1,200.00',
    '−₹24.00',
    '−₹4.32',
    '₹1,171.68',
    '₹1,171.67',
    '−₹0.01',
  ])
  await modal.locator('summary').click()
  await modal.getByText(/12:43:03 IST/).waitFor()
  await page.keyboard.press('Escape')
  assert.ok(await open.evaluate((el) => el.matches(':focus')))
  await page.setViewportSize({ width: 390, height: 844 })
  await page.addStyleTag({ content: 'html{font-size:200% !important}' })
  await page.locator('.reading').waitFor()
  assert.equal(await page.getByRole('article').count(), 6)
  await checkWidth()
  assert.deepEqual(privateRequests, [])
  page.off('request', record)
  await page.setViewportSize({ width: 1440, height: 960 })
  await page.locator('header a').click()
  await button('Sign in').waitFor()
  console.log(
    'PASS public receipt flow, scroll navigation, exact amounts, keyboard, zoom, API isolation and protected dashboard',
  )
}
try {
  await verifyStory()
  await visit('/overview')
  await verifyThemes()
  const icon = await page.locator('link[rel="icon"]').getAttribute('href')
  assert.ok(icon)
  await page.evaluate(async (url) => {
    const image = new globalThis.Image()
    image.src = url
    await image.decode()
  }, icon)
  console.log('PASS console icon loads and decodes')
  await shot('login')
  await see('−₹0.01')
  for (const width of [390, 768, 1440]) {
    await page.setViewportSize({ width, height: width === 1440 ? 960 : 844 })
    await checkWidth()
    if (width === 390) await shot('login-mobile')
    const zoom = await page.addStyleTag({
      content: 'html{font-size:200% !important}',
    })
    try {
      await checkWidth()
    } finally {
      await zoom.evaluate((el) => el.remove())
    }
  }
  const username = field('Username'),
    password = field('Password')
  await button('Sign in').click()
  await see('Enter your username.')
  assert.ok(await username.evaluate((el) => el.matches(':focus')))
  await username.fill('invalid user')
  await button('Sign in').click()
  assert.equal(await username.getAttribute('aria-invalid'), 'true')
  await username.fill('viewer')
  await button('Sign in').click()
  await see('Enter your password.')
  assert.ok(await password.evaluate((el) => el.matches(':focus')))
  await password.fill('invalid')
  await button('Show password').click()
  assert.equal(await password.getAttribute('type'), 'text')
  await button('Hide password').click()
  assert.equal(await password.getAttribute('type'), 'password')
  await button('Show password').click()
  const endpoint = '**/api/v1/sessions'
  let attempts = 0,
    release
  const gate = new Promise((resolve) => {
    release = resolve
  })
  await page.route(endpoint, async (route) => {
    attempts++
    await gate
    await route.fulfill({ status: 503, json: {} })
  })
  await password.press('Enter')
  try {
    await page.locator('button[type=submit][aria-busy=true]').waitFor()
    assert.equal(await password.getAttribute('type'), 'password')
    await page.locator('form.login').evaluate((form) => form.requestSubmit())
    assert.ok(await page.locator('button[type=submit]').isDisabled())
  } finally {
    release()
  }
  await see('Service unavailable. Please retry.')
  await page.unroute(endpoint)
  assert.equal(attempts, 1)
  assert.equal(await username.inputValue(), 'viewer')
  assert.ok(await password.evaluate((el) => el.matches(':focus')))
  console.log(
    'PASS sign-in layout, zoom, validation, password visibility, delayed submission, repeat guard and recovery',
  )
  await checkWidth()
  await field('Username').fill('viewer')
  await field('Password').fill('invalid')
  const credentials = page.waitForRequest(
    (req) => req.method() === 'POST' && req.url().endsWith('/api/v1/sessions'),
  )
  await button('Sign in').click()
  assert.deepEqual(Object.keys((await credentials).postDataJSON()).sort(), [
    'password',
    'username',
  ])
  await see('Incorrect username or password.')
  await shot('login-error')
  const [sale] = await Promise.all([0, 1, 2, 3, 4, 5].map(pay))
  await login('viewer')
  await verifyLive()
  const primary = page.getByRole('navigation', { name: 'Primary' })
  const link = (name) => primary.getByRole('link', { name, exact: true })
  assert.equal(await primary.getByRole('link').count(), 5)
  for (const name of ['Ledger', 'Simulator', 'Audit log'])
    assert.equal(await link(name).count(), 0)
  await page.getByRole('link', { name: 'Skip to content' }).focus()
  await page.keyboard.press('Enter')
  assert.ok(await page.locator('main').evaluate((el) => el.matches(':focus')))
  await button('Collapse sidebar').click()
  await visit('/overview')
  await button('Expand sidebar').waitFor()
  await link('Payments').focus()
  await page.keyboard.press('Enter')
  await page.getByRole('main', { name: 'Payments', exact: true }).waitFor()
  await see('Payment activity')
  assert.equal(await link('Payments').getAttribute('aria-current'), 'page')
  await checkWidth()
  await shot('compact')
  await button('Expand sidebar').click()
  await link('Overview').click()
  await see('Payment status')
  await page.setViewportSize({ width: 390, height: 844 })
  const menu = button('Open menu')
  await menu.focus()
  await page.keyboard.press('Enter')
  await page.getByRole('dialog').waitFor()
  await page.keyboard.press('Escape')
  assert.ok(await menu.evaluate((el) => el.matches(':focus')))
  await menu.click()
  await page.setViewportSize({ width: 1440, height: 960 })
  await page.getByRole('dialog').waitFor({ state: 'detached' })
  await see('Recent payments')
  console.log(
    'PASS viewer navigation, skip link, sidebar persistence, active route, drawer focus and resize',
  )
  await picker.selectOption('dark')
  await checkTheme('dark')
  await shot('overview-dark')
  await picker.selectOption('light')
  await shot('overview')
  await verifyOverview()
  await checkWidth()
  await visit('/ledger')
  await see('Return to overview')
  await see('Restricted access')
  await logout()
  await login('finance')
  await link('Ledger').waitFor()
  assert.equal(await link('Audit log').count(), 0)
  await visit('/payments')
  const search = field('Exact order, payment or provider ID')
  const missing = 'NO-MATCH-' + randomUUID()
  const missingUrl = (url) =>
    url.pathname === '/api/v1/payments' &&
    url.searchParams.get('search') === missing
  let releaseRead
  const readGate = new Promise((resolve) => {
    releaseRead = resolve
  })
  await page.route(
    missingUrl,
    async (route) => {
      await readGate
      await route.fulfill({ status: 503, json: {} })
    },
    { times: 1 },
  )
  await page.emulateMedia({ reducedMotion: 'reduce' })
  await search.fill(missing)
  await button('Apply').click()
  try {
    await see('Loading…')
    assert.equal(
      await page
        .locator('main [role=status] svg')
        .first()
        .evaluate((el) => globalThis.getComputedStyle(el).animationName),
      'none',
    )
  } finally {
    releaseRead()
  }
  await see('Service unavailable. Please retry.')
  await button('Retry').click()
  await see('No payments in this selection')
  await page.emulateMedia({ reducedMotion: 'no-preference' })
  await search.fill(sale.providerId)
  await button('Apply').click()
  await page.getByRole('link', { name: sale.orderRef, exact: true }).click()
  await see('Payment details')
  await page.locator('a.back').click()
  await page.locator('a.order-ref:focus').waitFor()
  assert.equal(await search.inputValue(), sale.providerId)
  await page.getByRole('link', { name: 'Captured', exact: true }).click()
  await page.waitForURL((url) => url.searchParams.get('status') === 'CAPTURED')
  assert.equal(new URL(page.url()).searchParams.get('search'), sale.providerId)
  await page.getByRole('link', { name: sale.orderRef, exact: true }).click()
  await see('Payment details')
  await see('Settlement movements')
  await shot('payment-detail')
  const trigger = button('Issue refund')
  await trigger.focus()
  await page.keyboard.press('Enter')
  const dialog = page.getByRole('dialog')
  await dialog.waitFor()
  assert.ok(
    await field('Amount in rupees').evaluate((el) => el.matches(':focus')),
  )
  await page.keyboard.press('Escape')
  await dialog.waitFor({ state: 'detached' })
  assert.ok(await trigger.evaluate((el) => el.matches(':focus')))
  await trigger.click()
  const refundRef = await field('Refund reference').inputValue()
  await button('Use full balance').click()
  await dialog.getByText('₹0.00', { exact: true }).waitFor()
  await field('Amount in rupees').fill('2000000')
  assert.ok(await button('Review refund').isDisabled())
  await field('Amount in rupees').fill('12.50')
  await page
    .getByRole('dialog')
    .getByRole('textbox', { name: 'Reason' })
    .fill('Customer correction')
  await button('Review refund').click()
  await button('Edit').click()
  assert.equal(await field('Refund reference').inputValue(), refundRef)
  assert.equal(await field('Amount in rupees').inputValue(), '12.50')
  assert.equal(
    await dialog.getByRole('textbox', { name: 'Reason' }).inputValue(),
    'Customer correction',
  )
  await button('Review refund').click()
  const keys = []
  let releasePost
  const postGate = new Promise((resolve) => {
    releasePost = resolve
  })
  const refundUrl = '**/api/v1/payments/' + sale.paymentId + '/refunds'
  await page.route(refundUrl, async (route) => {
    keys.push(route.request().headers()['idempotency-key'])
    if (keys.length === 1) {
      await postGate
      await route.fulfill({ status: 503, json: {} })
    } else await route.continue()
  })
  const confirm = button('Confirm refund of ₹12.50')
  await confirm.click()
  try {
    await see('Submitting…')
    assert.ok(await button('Submitting…').isDisabled())
    await dialog
      .locator('form:visible')
      .evaluate((form) => form.requestSubmit())
    await page.keyboard.press('Escape')
    assert.ok(await dialog.isVisible())
    await checkWidth()
    await shot('refund-pending')
  } finally {
    releasePost()
  }
  await see('Service unavailable. Please retry.')
  await see('Customer correction')
  assert.equal(keys.length, 1)
  assert.ok(keys[0])
  await shot('refund-retry')
  await confirm.click()
  await see('Refund history')
  await page.unroute(refundUrl)
  assert.deepEqual(keys, [keys[0], keys[0]])
  console.log(
    'PASS loading, read retry, empty result, keyboard focus, draft preservation, repeat submission and idempotent refund retry',
  )
  await see('Succeeded')
  await page.keyboard.press('Escape')
  console.log(
    'PASS login, role guard, exact provider search, refund preview, limit and live confirmation',
  )
  await visit('/ledger')
  await see('Balanced')
  await page
    .getByRole('button', { name: /Capture ·/ })
    .first()
    .click()
  await see('Capture journal')
  await page.locator('dialog').getByText('Total', { exact: true }).waitFor()
  await shot('ledger-journal')
  await page.keyboard.press('Escape')
  await logout()
  await login('admin')
  await link('Audit log').waitFor()
  await link('Simulator').waitFor()
  await visit('/chaos')
  await button('Create scenario').click()
  await see('Job result')
  await button('Clock').click()
  assert.ok(
    await page
      .locator('input[name=scenarioId]')
      .evaluate((el) => el.matches(':focus')),
  )
  await field('Advance by minutes').fill('1')
  await button('Advance clock').click()
  await see('60000 ms')
  const ref = 'TEST-' + randomUUID().slice(0, 8)
  await page.locator('select[name=gateway]').selectOption('MOCK_RAZORPAY')
  await field('Payout reference').fill(ref)
  await page.locator('select[name=bankFault]').selectOption('SHORT')
  await button('Generate payout').click()
  const documents = []
  for (const kind of ['provider', 'bank']) {
    const link = page.getByRole('link', {
      name: 'Download ' + kind,
      exact: false,
    })
    const [download] = await Promise.all([
      page.waitForEvent('download'),
      link.click(),
    ])
    documents.push({ kind, buffer: readFileSync(await download.path()) })
  }
  await visit('/audit')
  await see('Recorded events')
  await page.locator('summary').first().click()
  await page.locator('pre').first().waitFor()
  await page.locator('.audit-trace[open]').waitFor()
  await shot('audit-detail')
  await logout()
  console.log('PASS scenario, virtual time, payout reports and audit detail')
  await login('operator')
  for (const { kind, buffer } of documents) {
    await visit('/reconciliation')
    await button('Import file').click()
    await page
      .locator('dialog select[name=gateway]')
      .selectOption('MOCK_RAZORPAY')
    await page
      .locator('dialog select[name=kind]')
      .selectOption(kind.toUpperCase())
    await field('External reference').fill(
      kind === 'provider' ? ref : 'BANK-' + ref,
    )
    await page.locator('input[type=file]').setInputFiles({
      name: kind + '.json',
      mimeType: 'application/json',
      buffer,
    })
    await button('Upload and validate').click()
    await see('Ready')
    if (kind === 'provider') {
      await page.getByRole('link', { name: /View payout/ }).click()
      await see('Payout breakdown')
    }
  }
  await visit('/reconciliation')
  await button('New run').click()
  await page
    .locator('dialog select[name=gateway]')
    .selectOption('MOCK_RAZORPAY')
  await button('Start reconciliation').click()
  await see('Run summary')
  await see('Cleared value')
  await shot('reconciliation-run')
  await see('Completed')
  await page.getByRole('link', { name: /View exceptions/ }).click()
  await page
    .getByRole('link', { name: 'Bank amount', exact: true })
    .first()
    .click()
  await see('Discrepancy')
  const evidenceAmounts = page.locator('main .figures dd')
  await evidenceAmounts.filter({ hasText: '−₹0.01' }).waitFor()
  assert.equal(await evidenceAmounts.count(), 3)
  for (const amount of await evidenceAmounts.allTextContents())
    assert.match(amount, /₹/)
  await shot('bank-discrepancy')
  await button('Update case').click()
  assert.equal(await page.locator('option[value=acceptRisk]').count(), 0)
  await field('New owner').fill('operator')
  await field('Reason').fill('Investigate short payment')
  await button('Confirm assign').click()
  await see('Investigate short payment')
  const casePath = new URL(page.url()).pathname
  console.log(
    'PASS ledger, journal, both evidence imports, payout, run, bank discrepancy and case assignment',
  )
  await logout()
  await login('finance')
  await visit(casePath)
  await see('Investigate short payment')
  await button('Update case').click()
  await page.locator('dialog select').selectOption('acceptRisk')
  await field('Reason').fill('Review completed for synthetic test')
  await button('Confirm accept risk').click()
  await see('Accepted risk')
  await see('Review completed for synthetic test')
  console.log('PASS finance decision with persistent case history')
  await logout()
  await login('admin')
  const project = process.env.CONSOLE_TEST_PROJECT
  await visit('/chaos')
  await button('Create scenario').click()
  await see('Job result')
  await field('Payments per burst').fill('1')
  await field('Hold the first payment’s callback for replay').check()
  await button('Start burst').click()
  const held = page.getByRole('link', { name: 'Review payment 1', exact: true })
  await held.waitFor()
  const heldJob = new URL(page.url()).search
  await shot('burst')
  await held.click()
  await see('Simulated hold')
  await see('History entries')
  await shot('failed-delivery')
  await button('Replay event').click()
  await field('Reason').fill('Release held demo callback after inspection')
  await button('Confirm replay').click()
  await see('Replay result')
  await see('Applied')
  await see('Resolved')
  await visit('/chaos' + heldJob)
  await see('Razorpay · 1 of 1 finished')
  await see('Completed')
  assert.equal(await held.count(), 0)
  console.log(
    'PASS held valid callback replayed through its owner and burst completed',
  )
  await visit('/chaos')
  await page.getByRole('combobox', { name: 'Preset' }).selectOption('dropped')
  await button('Create scenario').click()
  await see('Job result')
  await field('Payments per burst').fill('3')
  await button('Start burst').click()
  await see('Razorpay · 0 of 3 finished')
  const burstPath = new URL(page.url()).search
  assert.match(burstPath, /job=/)
  await page.reload()
  await see('Razorpay · 0 of 3 finished')
  await checkWidth()
  console.log(
    'PASS admin-only burst submitted and in-flight status restored after reload',
  )
  if (project) {
    assert.match(project, /^reconplus-console-[0-9a-f-]{36}$/)
    // Create a malformed synthetic fact only after settlement because quarantine blocks later runs.
    execFileSync(
      'docker',
      [
        'compose',
        '-p',
        project,
        '--profile',
        'demo',
        'exec',
        '-T',
        'ops-events',
        'node',
        '--input-type=module',
      ],
      {
        timeout: 30000,
        input: `
 import {createRequire} from 'node:module'
 import {randomUUID} from 'node:crypto'
 import {paymentTopic} from '@reconplus/contracts/webhooks.js'
 const {KafkaJS}=createRequire('/opt/infra/package.json')('@confluentinc/kafka-javascript')
 const producer=new KafkaJS.Kafka({kafkaJS:{brokers:['redpanda:9092']}}).producer({kafkaJS:{acks:-1}})
 await producer.connect()
 try{
 const aggregateId=randomUUID()
 await producer.send({topic:paymentTopic,messages:[{key:aggregateId,value:JSON.stringify({aggregateId,eventId:randomUUID()})}]})
 }finally{await producer.disconnect()}
 `,
      },
    )
    for (let i = 0; i < 30; i++) {
      const response = await page.request.get(
        origin + '/api/v1/failures?group=ledger.payments.v1',
      )
      if ((await response.json()).items?.length) break
      await delay(500)
    }
    await visit('/failures?group=ledger.payments.v1')
    await page
      .getByRole('link', { name: 'Invalid payload', exact: true })
      .first()
      .click()
    await button('Replay event').click()
    await field('Reason').fill('Check archived evidence')
    await button('Confirm replay').click()
    await see('Replay result')
    await see('Quarantined')
    console.log(
      'PASS administrator replay and continued quarantine of invalid evidence',
    )
  }
  for (const width of [390, 768, 1280, 1440]) {
    await page.emulateMedia({ colorScheme: 'dark' })
    if (width === 390) await picker.selectOption('system')
    await checkTheme('dark')
    await page.setViewportSize({ width, height: 844 })
    for (const [path, text] of [
      ['/overview', 'Payment status'],
      ['/payments', 'Payment activity'],
      ['/payments/' + sale.paymentId, 'Payment details'],
      ['/reconciliation', 'Run history'],
      ['/exceptions', 'Case queue'],
      ['/failures', 'Delivery queue'],
      ['/audit', 'Recorded events'],
      ['/chaos', 'Payout evidence'],
    ]) {
      await visit(path)
      await see(text)
      await page.evaluate(() => globalThis.document.fonts.ready)
      await page
        .locator('main [role=status]')
        .first()
        .waitFor({ state: 'hidden' })
      assert.equal(await page.locator('main [role=alert]').count(), 0)
      await checkWidth()
      if (path === '/overview') {
        if (width === 390) {
          await shot('mobile-dark')
          await button('Open menu').click()
          await page
            .getByRole('dialog')
            .evaluate((el) =>
              Promise.all(
                el
                  .getAnimations()
                  .map((animation) => animation.finished.then(() => true)),
              ),
            )
          await shot('drawer-dark')
          await picker.selectOption('light')
          await page.keyboard.press('Escape')
          await checkTheme('light')
          await shot('mobile')
          await button('Open menu').click()
          await picker.selectOption('system')
          await page.keyboard.press('Escape')
          await checkTheme('dark')
        }
        await checkTypography()
      }
    }
  }
  await page.setViewportSize({ width: 390, height: 844 })
  await visit('/chaos' + burstPath)
  await page
    .getByText('3 recovered by lookup', { exact: true })
    .waitFor({ timeout: 95000 })
  await see('Razorpay · 3 of 3 finished')
  await see('Completed')
  await page.getByText('Inspect burst payments').click()
  await field('Burst results').selectOption('recovered')
  assert.equal(await page.locator('.burst-items a').count(), 3)
  await checkWidth()
  await page.getByRole('link', { name: 'Payment 1', exact: true }).click()
  await see('Payment details')
  await see('Captured')
  await checkWidth()
  console.log(
    'PASS three dropped callbacks recovered by real provider lookups, mobile progress and payment drill-down',
  )
  await button('Open menu').click()
  await page.getByRole('link', { name: 'Overview', exact: true }).click()
  await see('Payment status')
  await button('Open menu').click()
  await logout()
  await checkWidth()
  await page.clock.install()
  await login('viewer')
  await page.clock.fastForward(31 * 60 * 1000)
  await button('Sign in').waitFor()
  console.log(
    'PASS automatic sign-out after 31 simulated minutes of inactivity',
  )
  console.log('PASS responsive routes, mobile navigation and sign-out')
  assert.deepEqual(errors, [])
} catch (error) {
  console.error(
    errors,
    await page
      .locator('body')
      .innerText()
      .then((s) => s.slice(0, 1200)),
  )
  throw error
} finally {
  await browser.close()
}
