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
    const r = await fetch(url + '/' + paymentId, { headers: { authorization } })
    const payment = await r.json()
    if (payment.status === 'CAPTURED') return payment
    await delay(300)
  }
  throw Error('Capture not received')
}
async function shot(name) {
  if (process.env.UI_SHOTS)
    await page.screenshot({ path: 'docs/console/' + name + '.png' })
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
try {
  await visit('/overview')
  const icon = await page.locator('link[rel="icon"]').getAttribute('href')
  assert.ok(icon)
  await page.evaluate(async (url) => {
    const image = new globalThis.Image()
    image.src = url
    await image.decode()
  }, icon)
  console.log('PASS console icon loads and decodes')
  await shot('login')
  await checkWidth()
  await field('Username').fill('viewer')
  await field('Password').fill('invalid')
  await button('Sign in').click()
  await see('Incorrect username or password.')
  const [sale] = await Promise.all([0, 1, 2, 3, 4, 5].map(pay))
  await login('viewer')
  await verifyLive()
  await shot('overview')
  await checkWidth()
  await visit('/ledger')
  await see('Return to overview')
  await logout()
  await login('finance')
  await visit('/payments')
  await field('Exact order, payment or provider ID').fill(sale.providerId)
  await button('Apply').click()
  await page.getByRole('link', { name: sale.orderRef, exact: true }).click()
  await see('Payment details')
  await button('Issue refund').click()
  await field('Amount in rupees').fill('2000000')
  assert.ok(await button('Review refund').isDisabled())
  await field('Amount in rupees').fill('12.50')
  await page
    .getByRole('dialog')
    .getByRole('textbox', { name: 'Reason' })
    .fill('Customer correction')
  await button('Review refund').click()
  await button('Confirm refund of ₹12.50').click()
  await see('Refund history')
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
  await page.keyboard.press('Escape')
  await logout()
  await login('admin')
  await visit('/chaos')
  await button('Create scenario').click()
  await see('Job result')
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
  await see('Completed')
  await page.getByRole('link', { name: /View exceptions/ }).click()
  await page
    .getByRole('link', { name: 'Bank amount', exact: true })
    .first()
    .click()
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
  for (const width of [390, 768, 1280]) {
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
      if (width === 390 && path === '/overview') await shot('mobile')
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
