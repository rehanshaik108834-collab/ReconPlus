import request from 'supertest'
import { it, expect, vi, afterEach } from 'vitest'
import { gateway } from '../../infra/sandbox/guest.mjs'
import { SandboxSlot } from '../../infra/sandbox/slot.mjs'
const host = '127.0.0.1:41804'
const origin = 'http://' + host
const current = '/api/v1/sessions/current'
const guest = '/api/v1/guest'
let server
afterEach(() => {
  server?.close()
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})
async function setup(seedIds) {
  const driver = {
    lock: async () => () => {},
    create: async () => ({ seedIds, origin: 'http://127.0.0.1:55555' }),
    cleanup: async () => {},
    verify: async () => {},
    seed: async () => {},
    viewer: vi.fn(async () => 'rp_session=private'),
  }
  const slot = new SandboxSlot(driver)
  await slot.start()
  server = gateway(slot, origin, '<html lang="en">')
  const client = request(server.app)
  const call = (method, path, cookie = '') =>
    client[method](path)
      .set('Host', host)
      .set('Origin', origin)
      .set('Cookie', cookie)
  const enter = (cookie) =>
    call('post', guest, cookie).set('X-ReconPlus-Guest', 'enter')
  return { driver, call, enter, slot }
}
async function open(enter) {
  const result = await enter().expect(204)
  const cookie = result.headers['set-cookie'][0]
  expect(cookie).toMatch(/^rp_guest=[a-f0-9]{64};/)
  expect(cookie).toContain('HttpOnly')
  expect(cookie).toContain('SameSite=Strict')
  return cookie.split(';')[0]
}
it('requires explicit same-origin admission, one visit and a separate proof to exit', async () => {
  const { enter, call, driver } = await setup()
  await call('get', current).expect(401)
  await call('post', guest).expect(403)
  await enter().set('Origin', 'http://example.invalid').expect(403)
  const cookie = await open(enter)
  await enter(cookie).expect(204)
  await enter().expect(409)
  expect(driver.viewer).toHaveBeenCalledOnce()
  const session = (await call('get', current, cookie).expect(200)).body
  expect(session.user.roles).toEqual(['viewer'])
  expect(JSON.stringify(session)).not.toContain('private')
  await call('get', current, cookie + '; ' + cookie).expect(401)
  await call('delete', current, cookie).expect(403)
  await call('delete', current, cookie)
    .set('x-csrf-token', session.csrfToken)
    .expect(204)
  await call('get', current, cookie).expect(401)
})
it('limits guest requests to approved reads and strips browser credentials', async () => {
  const { enter, call } = await setup()
  const cookie = await open(enter)
  const fetch = vi.fn(async () => Response.json({ items: [] }))
  vi.stubGlobal('fetch', fetch)
  for (const route of [
    '/audit',
    '/chaos',
    '/ledger/accounts',
    '/sessions',
    '/payments/../audit',
  ])
    await call('get', '/api/v1' + route, cookie).expect(403)
  await call('post', '/api/v1/payments', cookie).expect(403)
  await call('get', '/api/v1/payments', cookie)
    .set('Authorization', 'blocked')
    .expect(403)
  expect(fetch).not.toHaveBeenCalled()
  await call(
    'get',
    '/api/v1/payments?limit=5',
    cookie + '; rp_session=other',
  ).expect(200)
  expect(fetch.mock.calls[0][1].headers).toEqual({
    cookie: 'rp_session=private',
    connection: 'close',
  })
})
it('revokes expired sessions even before the timer runs', async () => {
  const { enter, call } = await setup()
  const cookie = await open(enter)
  vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 1200001)
  await call('get', current, cookie).expect(401)
})
it('never admits a second visitor while viewer login is pending', async () => {
  const { enter, driver } = await setup()
  const pending = Promise.withResolvers()
  driver.viewer.mockReturnValueOnce(pending.promise)
  const first = open(enter)
  await vi.waitFor(() => expect(driver.viewer).toHaveBeenCalledOnce())
  await enter().expect(409)
  pending.resolve('rp_session=private')
  await first
})

it('discards a lease after a failed internal viewer login', async () => {
  const { driver, enter, slot } = await setup()
  driver.viewer.mockRejectedValueOnce(Error('viewer unavailable'))
  await enter().expect(503)
  await vi.waitFor(() => expect(slot.state).toBe('ready'))
  await open(enter)
})
it('does not deliver late data after sign-out', async () => {
  const { call, enter } = await setup()
  const cookie = await open(enter)
  const { body } = await call('get', current, cookie)
  const pending = Promise.withResolvers()
  const read = vi.fn(() => pending.promise)
  vi.stubGlobal('fetch', read)
  const result = call('get', '/api/v1/overview', cookie).then((r) => r)
  await vi.waitFor(() => expect(read).toHaveBeenCalledOnce())
  await call('delete', current, cookie)
    .set('x-csrf-token', body.csrfToken)
    .expect(204)
  pending.resolve(Response.json({ private: true }))
  expect((await result).status).toBe(401)
})

it('requires a guest proof, an empty payload and a valid key for experiments', async () => {
  const { enter, call, driver } = await setup()
  const cookie = await open(enter)
  const { body } = await call('get', current, cookie)
  const id = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
  driver.merchant = vi.fn(async () => ({
    status: 202,
    body: { paymentId: id },
  }))
  const post = (path = '', proof = body.csrfToken) =>
    call('post', guest + '/payments' + path, cookie)
      .set('X-CSRF-Token', proof)
      .set('Idempotency-Key', id)
  await post('', 'wrong').send({}).expect(403)
  await post().send({ amountPaise: '50' }).expect(400)
  await post('/' + id + '/refund')
    .send({})
    .expect(403)
  await post().set('Idempotency-Key', 'bad').send({}).expect(400)
  expect(driver.merchant).not.toHaveBeenCalled()
  await post().send({}).expect(202, { paymentId: id })
  await post().send({}).expect(202, { paymentId: id })
  expect(driver.merchant).toHaveBeenCalledOnce()
})

it('pins guest capabilities without changing credentials upstream, ownership or allowance', async () => {
  const { enter, call, driver } = await setup()
  const cookie = await open(enter)
  const first = (await call('get', current, cookie)).body
  const id = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
  const switchTo = (role, proof) =>
    call('post', guest + '/role/' + role, cookie).set('X-CSRF-Token', proof)
  const post = (proof, path = '') =>
    call('post', guest + '/payments' + path, cookie)
      .set('X-CSRF-Token', proof)
      .set('Idempotency-Key', id)
      .send({})
  for (const role of [
    'admin',
    'operator',
    'finance?admin=true',
    'viewer/extra',
  ])
    await switchTo(role, first.csrfToken).expect(403)
  await switchTo('finance', 'bad').expect(403)
  await switchTo('viewer', first.csrfToken).send({}).expect(400)
  const viewer = (await switchTo('viewer', first.csrfToken).expect(200)).body
  expect(viewer.user).toEqual(first.user)
  await switchTo('operations', first.csrfToken).expect(403)
  await post(viewer.csrfToken).expect(403)
  const ops = (await switchTo('operations', viewer.csrfToken).expect(200)).body
  const pending = Promise.withResolvers()
  driver.merchant = vi.fn().mockReturnValueOnce(pending.promise)
  const payment = post(ops.csrfToken).then((r) => r)
  await vi.waitFor(() => expect(driver.merchant).toHaveBeenCalledOnce())
  await switchTo('viewer', ops.csrfToken).expect(409)
  pending.resolve({ status: 202, body: { paymentId: id } })
  expect((await payment).status).toBe(202)
  const refund = '/' + id + '/refund'
  await post(ops.csrfToken, refund).expect(403)
  const finance = (await switchTo('finance', ops.csrfToken).expect(200)).body
  await post(ops.csrfToken).expect(403)
  await post(finance.csrfToken).expect(403)
  const sale = driver.merchant.mock.calls[0][3]
  driver.merchant
    .mockResolvedValueOnce({
      status: 200,
      body: { ...sale, status: 'CAPTURED', refundablePaise: '120000' },
      etag: '"1"',
    })
    .mockResolvedValueOnce({ status: 202, body: {} })
  await post(finance.csrfToken, refund).expect(202)
  await call('post', '/api/v1/payments', cookie).expect(403)
  const guided = (await switchTo('guided', finance.csrfToken).expect(200)).body
  expect(guided.user.roles).toEqual(['viewer'])
  vi.stubGlobal('fetch', async () => Response.json({ items: [] }))
  expect(
    (await call('get', '/api/v1/payments', cookie)).body.guestRemaining,
  ).toBe(4)
  expect(driver.viewer).toHaveBeenCalledOnce()
})

it('rejects forged source metadata and fails closed without a baseline', async () => {
  const { enter, call } = await setup()

  const cookie = await open(enter)
  const fetch = vi.fn(async () => Response.json({ items: [] }))
  vi.stubGlobal('fetch', fetch)
  for (const suffix of [
    'payments?source=unknown',
    'overview?source=mine&source=simulator',
    'payments?sandboxScope=mine',
    'payments?%73andboxScope=preloaded',
    'failures?source=mine',
  ]) {
    await call('get', '/api/v1/' + suffix, cookie).expect(400)
  }
  expect(fetch).not.toHaveBeenCalled()
  await call('get', '/api/v1/payments?source=mine', cookie).expect(503)
})
it('forwards only the server baseline and preserves other payment filters', async () => {
  const id = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
  const { enter, call } = await setup([id])
  const cookie = await open(enter)
  const fetch = vi.fn(async () => Response.json({ items: [] }))
  vi.stubGlobal('fetch', fetch)
  for (const route of ['overview', 'payments']) {
    await call(
      'get',
      '/api/v1/' + route + '?source=mine&from=2026-01-01T00:00:00Z',
      cookie,
    ).expect(200)
    const params = new URL(fetch.mock.calls.at(-1)[0]).searchParams
    expect(params.get('sandboxScope')).toBe('mine,' + id)
    expect(params.get('from')).toBe('2026-01-01T00:00:00Z')
    expect(params.has('source')).toBe(false)
  }
})

it('expires at ten idle minutes despite session and data polling, then isolates the replacement', async () => {
  let time = 0
  vi.spyOn(Date, 'now').mockImplementation(() => time)
  const { enter, call, driver } = await setup()
  const cookie = await open(enter)
  const session = async () =>
    (await call('get', current, cookie).expect(200)).body
  const first = await session()
  expect(first.warning).toBeNull()
  vi.stubGlobal('fetch', async () => Response.json({}))
  time = 540000
  expect((await session()).warning).toBe('idle')
  time = 599999
  await call('get', '/api/v1/overview', cookie).expect(200)
  await call('post', guest + '/activity', cookie).expect(403)
  await call('post', guest + '/activity', cookie)
    .set('X-CSRF-Token', first.csrfToken)
    .send({})
    .expect(400)
  await call('post', guest + '/activity', cookie)
    .set('X-CSRF-Token', first.csrfToken)
    .set('Origin', 'http://example.invalid')
    .expect(403)
  time = 600000
  await call('post', guest + '/activity', cookie)
    .set('X-CSRF-Token', first.csrfToken)
    .expect(401)
  const fresh = await open(enter)
  expect(driver.viewer).toHaveBeenCalledTimes(2)
  await call('get', current, cookie).expect(401)
  await call('post', guest + '/activity', fresh)
    .set('X-CSRF-Token', first.csrfToken)
    .expect(403)
  expect((await call('get', current, fresh)).body.user.id).not.toBe(
    first.user.id,
  )
})
it('renews idle time but never moves the 20 minute cap across role changes', async () => {
  let time = 0
  vi.spyOn(Date, 'now').mockImplementation(() => time)
  const { enter, call } = await setup()
  const cookie = await open(enter)
  const first = (await call('get', current, cookie)).body
  const activity = (proof) =>
    call('post', guest + '/activity', cookie).set('X-CSRF-Token', proof)
  time = 590000
  await activity(first.csrfToken).expect(204)
  time = 600001
  expect(
    (await call('get', current, cookie).expect(200)).body.warning,
  ).toBeNull()
  time = 1140000
  const role = (
    await call('post', guest + '/role/viewer', cookie)
      .set('X-CSRF-Token', first.csrfToken)
      .expect(200)
  ).body
  expect(role.warning).toBe('absolute')
  time = 1199999
  await activity(first.csrfToken).expect(403)
  await activity(role.csrfToken).expect(204)
  time = 1200000
  await call('get', current, cookie).expect(401)
})
it('recycles without another HTTP request and cancels the old idle timer', async () => {
  vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] })
  try {
    const { enter, call, slot } = await setup()
    const cookie = await open(enter)
    const first = (await call('get', current, cookie)).body
    await vi.advanceTimersByTimeAsync(300000)
    await call('post', guest + '/activity', cookie)
      .set('X-CSRF-Token', first.csrfToken)
      .expect(204)
    await vi.advanceTimersByTimeAsync(599999)
    expect(slot.state).toBe('occupied')
    await vi.advanceTimersByTimeAsync(1)
    expect(slot.state).toBe('ready')
    await open(enter)
    await vi.advanceTimersByTimeAsync(300000)
    expect(slot.state).toBe('occupied')
  } finally {
    vi.useRealTimers()
  }
})

it('aborts outstanding reads and suppresses a late result when idle time expires', async () => {
  let time = 0
  vi.spyOn(Date, 'now').mockImplementation(() => time)
  const { enter, call } = await setup()
  const cookie = await open(enter)
  const pending = Promise.withResolvers()
  const started = Promise.withResolvers()
  vi.stubGlobal('fetch', async (_url, { signal }) => {
    started.resolve(signal)
    return pending.promise
  })
  const read = call('get', '/api/v1/overview', cookie).then((r) => r)
  const signal = await started.promise
  time = 600000
  await call('get', current, cookie).expect(401)
  expect(signal.aborted).toBe(true)
  const next = await open(enter)
  pending.resolve(Response.json({ private: true }))
  const result = await read
  expect(result.status).toBe(401)
  expect(result.text).not.toContain('private')
  await call('get', current, next).expect(200)
})

it('reserves reset, rotates credentials, keeps role, budget and deadline', async () => {
  let time = 0
  vi.spyOn(Date, 'now').mockImplementation(() => time)
  const { enter, call, driver } = await setup()
  const old = await open(enter)
  const first = (await call('get', current, old)).body
  const id = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
  driver.merchant = vi.fn(async () => ({
    status: 202,
    body: { paymentId: id },
  }))
  const post = (cookie, proof, path) =>
    call('post', guest + path, cookie).set('X-CSRF-Token', proof)
  await post(old, first.csrfToken, '/payments')
    .set('Idempotency-Key', id)
    .send({})
    .expect(202)
  time = 570000
  const role = (await post(old, first.csrfToken, '/role/operations')).body
  await post(old, first.csrfToken, '/reset').expect(403)
  await post(old, role.csrfToken, '/reset').send({}).expect(400)
  const latch = Promise.withResolvers()
  driver.seed = () => latch.promise
  const result = await post(old, role.csrfToken, '/reset').expect(202)
  const fresh = result.headers['set-cookie'][0].split(';')[0]
  expect(fresh).not.toBe(old)
  expect(result.body.resetting).toBe(true)
  await call('get', current, old).expect(401)
  await enter().expect(409)
  await post(fresh, result.body.csrfToken, '/reset').expect(409)
  await call('get', '/api/v1/overview', fresh).expect(409)
  latch.resolve()
  await vi.waitFor(() => expect(driver.viewer).toHaveBeenCalledTimes(2))
  const active = (await call('get', current, fresh).expect(200)).body
  expect(active.resetting).toBe(false)
  expect(active.demoRole).toBe('operations')
  expect(active.user.id).not.toBe(first.user.id)
  await post(fresh, role.csrfToken, '/payments').send({}).expect(403)
  await post(fresh, active.csrfToken, '/reset').expect(429)
  vi.stubGlobal('fetch', async () => Response.json({ items: [] }))
  expect(
    (await call('get', '/api/v1/payments', fresh)).body.guestRemaining,
  ).toBe(4)
  time = 1150000
  await post(fresh, active.csrfToken, '/activity').expect(204)
  time = 1200000
  await call('get', current, fresh).expect(401)
})
it('fails closed when replacement storage cannot be prepared', async () => {
  const { enter, call, driver, slot } = await setup()
  const old = await open(enter)
  const proof = (await call('get', current, old)).body.csrfToken
  driver.cleanup = async () => {
    throw Error('cleanup failed')
  }
  vi.spyOn(console, 'error').mockImplementation(() => {})
  const result = await call('post', guest + '/reset', old)
    .set('X-CSRF-Token', proof)
    .expect(202)
  await vi.waitFor(() => expect(slot.state).toBe('blocked'))
  await call(
    'get',
    current,
    result.headers['set-cookie'][0].split(';')[0],
  ).expect(401)
  await enter().expect(503)
})

it('limits admission without starving an active visit, then refills', async () => {
  let time = 0
  vi.spyOn(Date, 'now').mockImplementation(() => time)
  const { enter, call } = await setup()
  const cookie = await open(enter)
  for (let i = 0; i < 9; i++) await enter().expect(409)
  await enter().expect(429).expect('Retry-After', '5')
  const currentVisit = (await call('get', current, cookie).expect(200)).body
  time = 5000
  await enter().expect(409)
  const activity = () =>
    call('post', guest + '/activity', cookie).set(
      'X-CSRF-Token',
      currentVisit.csrfToken,
    )
  for (let i = 0; i < 30; i++) await activity().expect(204)
  await activity().expect(429)
  await call('delete', current, cookie)
    .set('X-CSRF-Token', currentVisit.csrfToken)
    .expect(204)
})
it('caps concurrent reads and returns capacity after a failed upstream call', async () => {
  const { enter, call } = await setup()
  const cookie = await open(enter)
  const pending = Promise.withResolvers()
  const read = vi.fn(async () => {
    await pending.promise
    return Response.json({})
  })
  vi.stubGlobal('fetch', read)
  const get = () => call('get', '/api/v1/overview', cookie)
  const batch = Promise.all(Array.from({ length: 12 }, () => get().expect(503)))
  await vi.waitFor(() => expect(read).toHaveBeenCalledTimes(12))
  await get().expect(429).expect('Retry-After', '1')
  pending.reject(Error('unavailable'))
  await batch
  read.mockResolvedValueOnce(Response.json({}))
  await get().expect(200)
})

it('bounds repeated full visit churn across sign-outs without charging busy retries', async () => {
  let time = 0
  vi.spyOn(Date, 'now').mockImplementation(() => time)
  const { enter, call } = await setup()
  for (let i = 0; i < 3; i++) {
    const cookie = await open(enter)
    await enter().expect(409)
    await enter(cookie).expect(204)
    const { body } = await call('get', current, cookie)
    await call('delete', current, cookie)
      .set('X-CSRF-Token', body.csrfToken)
      .expect(204)
  }
  await enter().expect(429).expect('Retry-After', '60')
  time = 60000
  await open(enter)
})

it('checks catalog prices, privileges, checkout replay and decline retries on one order', async () => {
  const { enter, call, driver } = await setup()
  const cookie = await open(enter)
  let { csrfToken } = (await call('get', current, cookie)).body
  const id = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
    second = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb'
  const buy = (data, key = id) =>
    call('post', guest + '/checkout', cookie)
      .set('X-CSRF-Token', csrfToken)
      .set('Idempotency-Key', key)
      .send(data)
  const line = { sku: 'tide', quantity: 2 },
    cart = { items: [line, { sku: 'dawn', quantity: 1 }], method: 'decline' }
  for (const data of [
    { ...cart, price: 1 },
    { ...cart, items: [] },
    { ...cart, items: [line, line] },
    ...[0, 4, 1.5].map((quantity) => ({
      ...cart,
      items: [{ ...line, quantity }],
    })),
    { ...cart, method: 'other' },
  ])
    await buy(data).expect(400)
  await buy({ retry: second }).expect(403)
  driver.merchant = vi.fn(async () => ({
    status: 202,
    body: { paymentId: id },
  }))
  await buy(cart).expect(202)
  await buy(cart).expect(202)
  await buy({ ...cart, method: 'upi' }).expect(409)
  expect(driver.merchant).toHaveBeenCalledOnce()
  const sale = driver.merchant.mock.calls[0][3]
  expect(sale.amountPaise).toBe('290000')
  expect(sale.gateway).toBe('MOCK_STRIPE')
  driver.merchant
    .mockResolvedValueOnce({
      status: 200,
      body: { ...sale, orderId: id, status: 'FAILED' },
    })
    .mockResolvedValueOnce({ status: 202, body: { paymentId: second } })
  await buy({ retry: id }, second).expect(202)
  await buy({ retry: id }, second).expect(202)
  expect(driver.merchant.mock.calls[2][2]).toBe('/orders/' + id + '/attempts')
  const shop = (await call('get', guest + '/store', cookie)).body
  expect(shop.remaining).toBe(3)
  expect(shop.receipts.map((r) => r.orderRef)).toEqual([
    sale.orderRef,
    sale.orderRef,
  ])
  csrfToken = (
    await call('post', guest + '/role/viewer', cookie).set(
      'X-CSRF-Token',
      csrfToken,
    )
  ).body.csrfToken
  await buy(cart).expect(403)
})

it('locks the recovery mode to one guest checkout and keeps the real clock by default', async () => {
  const { recoveryPolicy } = await import('@reconplus/contracts/sandbox.js')
  const { enter, call, driver } = await setup()
  const cookie = await open(enter)
  const { csrfToken } = (await call('get', current, cookie)).body
  const id = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
  driver.merchant = vi.fn(async () => ({
    status: 202,
    body: { paymentId: id },
  }))
  const buy = (confirmation) =>
    call('post', guest + '/checkout', cookie)
      .set('X-CSRF-Token', csrfToken)
      .set('Idempotency-Key', id)
      .send({
        method: 'upi',
        items: [{ sku: 'arch', quantity: 1 }],
        confirmation,
      })
  await buy('AD').expect(202)
  await buy('RL').expect(409)
  const ref = driver.merchant.mock.calls[0][3].orderRef
  expect(recoveryPolicy(ref, true)).toEqual({
    lookupMs: 8000,
    delivery: { delayMs: 20000 },
  })
  expect(recoveryPolicy(ref, false)).toBeNull()
  expect(recoveryPolicy('PRESS-' + id, true)).toBeNull()
  expect(recoveryPolicy('PRESS-RL-' + id, true)).toEqual({
    lookupMs: 60000,
    delivery: { dropBps: 10000 },
  })
  expect(recoveryPolicy('PRESS-RD-' + id, true)?.delivery.delayMs).toBe(85000)
  expect(
    (await call('get', guest + '/store', cookie)).body.receipts[0].confirmation,
  ).toBe('AD')
})

const experiment = {
  gateway: 'MOCK_STRIPE',
  count: 1,
  seed: 42,
  decline: 0,
  drop: 0,
  delay: 0,
  copies: 0,
  reorder: false,
}
const labPath = guest + '/experiments'
it('restricts lab commands and preserves the five-run cap through reset', async () => {
  const { call, slot, enter, driver } = await setup()
  const start = vi.fn(async () => crypto.randomUUID())
  slot.experiments = () => ({
    start,
    progress: async () => {
      throw Error('offline')
    },
  })
  const cookie = await open(enter)
  const proof = (await call('get', current, cookie)).body.csrfToken
  const submit = (key, data = experiment, csrf = proof) =>
    call('post', labPath, cookie)
      .set('x-csrf-token', csrf)
      .set('idempotency-key', key)
      .send(data)
  const id = crypto.randomUUID()
  await submit(id, experiment, 'wrong').expect(403)
  for (const field of [
    { count: 4 },
    { count: 0 },
    { copies: 4 },
    { delay: 91 },
    { decline: 101 },
    { drop: -1 },
    { reorder: 1 },
    { seed: 1.4 },
    { holdFirst: true },
    { scenarioId: id },
    { gateway: 'other' },
  ])
    await submit(id, { ...experiment, ...field }).expect(400)
  await submit('bad').expect(400)
  await Promise.all([submit(id).expect(202), submit(id).expect(202)])
  await submit(id, { ...experiment, count: 3 }).expect(409)
  for (let n = 1; n < 5; n++) await submit(crypto.randomUUID()).expect(202)
  await submit(crypto.randomUUID()).expect(429)
  await submit(id).expect(202)
  expect(start).toHaveBeenCalledTimes(5)
  const history = (await call('get', labPath, cookie)).body
  expect(history.runs).toHaveLength(5)
  expect(history.runs[0].stale).toBe(true)
  expect(JSON.stringify(history)).not.toContain(start.mock.calls[0][1])
  const viewer = (
    await call('post', guest + '/role/viewer', cookie).set(
      'x-csrf-token',
      proof,
    )
  ).body
  await submit(id, experiment, viewer.csrfToken).expect(403)
  const result = await call('post', guest + '/reset', cookie)
    .set('x-csrf-token', viewer.csrfToken)
    .expect(202)
  const fresh = result.headers['set-cookie'][0].split(';')[0]
  await vi.waitFor(() => expect(driver.viewer).toHaveBeenCalledTimes(2))
  expect((await call('get', labPath, fresh)).body).toEqual({
    runs: [],
    remaining: 0,
    canRun: false,
  })
  await call('get', labPath, cookie).expect(401)
})
it('reserves one identity across ambiguous replies and freezes outcomes before posting catches up', async () => {
  const { experiments } = await import('../../infra/sandbox/experiments.mjs')
  let now = 0
  vi.spyOn(Date, 'now').mockImplementation(() => now)
  const id = crypto.randomUUID(),
    jobId = crypto.randomUUID()
  const item = {
    paymentId: crypto.randomUUID(),
    status: 'CAPTURED',
    recovered: true,
    private: 'secret',
  }
  const start = vi
    .fn()
    .mockRejectedValueOnce(Error('response lost'))
    .mockResolvedValue(jobId)
  const progress = vi.fn(async () => ({
    jobId,
    gateway: experiment.gateway,
    status: 'COMPLETED',
    items: [item],
  }))
  const posted = vi.fn().mockResolvedValueOnce(false).mockResolvedValue(true)
  const lab = experiments({ start, progress, posted })
  expect((await lab.submit(id, experiment)).status).toBe(503)
  await Promise.all([lab.submit(id, experiment), lab.submit(id, experiment)])
  expect(start).toHaveBeenCalledTimes(2)
  expect(start.mock.calls[0]).toEqual(start.mock.calls[1])
  const first = await lab.history()
  expect(first.remaining).toBe(4)
  expect(first.runs[0]).toMatchObject({
    state: 'Finished',
    posted: 0,
    complete: false,
  })
  expect(first.runs[0].items[0]).not.toHaveProperty('private')
  item.status = 'FAILED'
  now += 2000
  const final = await lab.history()
  expect(final.runs[0]).toMatchObject({
    state: 'Finished',
    posted: 1,
    complete: true,
    items: [{ status: 'CAPTURED' }],
  })
  now += 3000
  expect(await lab.history()).toEqual(final)
  expect(progress).toHaveBeenCalledOnce()
  expect(posted).toHaveBeenCalledTimes(2)
})

it('limits guided commands to the active guest role and bodyless requests with current proof', async () => {
  const { slot, call, enter } = await setup()
  const path = guest + '/journey'
  await call('get', path).expect(401)
  const cookie = await open(enter)
  const start = vi.fn(() => 202)
  slot.journey = vi.fn(() => ({ read: () => ({ step: 'checkout' }), start }))
  let proof = (await call('get', current, cookie)).body.csrfToken
  const post = (action) =>
    call('post', path + '/' + action, cookie).set('X-CSRF-Token', proof)
  async function role(name) {
    proof = (
      await call('post', guest + '/role/' + name, cookie)
        .set('X-CSRF-Token', proof)
        .expect(200)
    ).body.csrfToken
  }
  await call('get', path, cookie).expect(200)
  await call('post', path + '/checkout', cookie).expect(403)
  await post('checkout').send({ amount: 1 }).expect(400)
  await post('other').expect(403)
  await role('viewer')
  await post('checkout').expect(403)
  await post('correct').expect(403)
  await role('operations')
  await post('refund').expect(403)
  await post('verify').expect(403)
  expect(start).not.toHaveBeenCalled()
  await post('checkout').expect(202)
  await role('finance')
  await post('checkout').expect(403)
  await post('correct').expect(202)
  expect(start.mock.calls).toEqual([['checkout'], ['correct']])
  expect(slot.journey).toHaveBeenCalledOnce()
})
