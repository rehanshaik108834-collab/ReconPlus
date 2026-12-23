import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import {
  businessDate,
  card,
  upi,
  orders,
  expected,
  totals,
  verifyBaseline,
} from './business.mjs'

export async function until(label, read, ready, timeout = 45000) {
  const end = Date.now() + timeout
  do {
    const result = await read()
    if (ready(result)) return result
    await delay(600)
  } while (Date.now() < end)
  throw Error('Sandbox seed timeout at ' + label)
}

// Only the trusted supervisor supplies these values, never a request body.
export function seedClient({ origin, secrets }, signal) {
  assert.match(origin, /^http:\/\/127\.0\.0\.1:[1-9]\d{0,4}$/)
  const secret = (name) => readFile(join(secrets, name), 'utf8')
  async function request(
    path,
    status,
    headers,
    body,
    method = body ? 'POST' : 'GET',
  ) {
    const form = body instanceof FormData
    const response = await fetch(origin + '/api/v1' + path, {
      method,
      redirect: 'error',
      signal: signal
        ? AbortSignal.any([signal, AbortSignal.timeout(14000)])
        : AbortSignal.timeout(20000),
      headers: {
        origin,
        connection: 'close',
        ...(!form && body ? { 'content-type': 'application/json' } : {}),
        ...headers,
      },
      body: form ? body : JSON.stringify(body),
    })
    assert.equal(
      response.status,
      status,
      'Seed ' + method + ' ' + path + ' returned ' + response.status,
    )
    return response
  }
  const sessions = []
  return {
    async charge({ orderRef, amountPaise, gateway }) {
      const response = await request(
        '/payments',
        202,
        {
          authorization: 'Bearer ' + (await secret('merchant_token')),
          'idempotency-key': 'seed-sale-' + orderRef,
        },
        { orderRef, amountPaise, gateway, currency: 'INR' },
      )
      return (await response.json()).paymentId
    },
    async login(username) {
      const response = await request(
        '/sessions',
        200,
        {},
        { username, password: await secret('ops_' + username) },
      )
      const cookie = response.headers.get('set-cookie').split(';')[0]
      const auth = { cookie, 'x-csrf-token': (await response.json()).csrfToken }
      sessions.push(auth)
      return {
        read: async (path) => request(path, 200, { cookie }),
        get: async (path) => (await request(path, 200, { cookie })).json(),
        post: async (path, key, body, headers = {}) =>
          (
            await request(
              path,
              202,
              { ...auth, 'idempotency-key': 'seed-' + key, ...headers },
              body,
            )
          ).json(),
      }
    },
    async close() {
      for (const auth of sessions)
        await request('/sessions/current', 204, auth, undefined, 'DELETE')
    },
  }
}
async function purchases(api, finance, admin) {
  const scenario = await admin.post('/chaos/scenarios', 'declines', {
    seed: 42,
    failureBps: 10000,
  })
  const job = await admin.post('/chaos/bursts', 'declined-orders', {
    gateway: card,
    scenarioId: scenario.scenarioId,
    count: 2,
  })
  const payments = []
  for (const order of orders) {
    payments.push({ order, id: await api.charge(order) })
  }
  await until(
    'captures',
    () => finance.get('/overview'),
    (r) => !r.partial && r.payments.capturedPaise === expected.gross,
  )
  const declines = await until(
    'declines',
    () => admin.get('/jobs/' + job.jobId),
    (r) => r.status === 'COMPLETED',
  )
  assert.equal(declines.failed, 2)
  for (const { order, id } of payments) {
    if (!order.refund) continue
    const path = '/payments/' + id
    const detail = await finance.read(path)
    assert.equal((await detail.json()).status, 'CAPTURED')
    const tag = detail.headers.get('etag')
    assert.ok(tag)
    const refundRef = 'RETURN-' + order.orderRef
    await finance.post(
      path + '/refunds',
      refundRef,
      { refundRef, reason: order.reason, amountPaise: order.refund },
      { 'if-match': tag },
    )
  }
  await until(
    'refund and ledger posting',
    () => finance.get('/overview'),
    (r) =>
      !r.partial &&
      r.payments.refundedPaise === expected.refunded &&
      r.ledger.outstandingPaise === expected.net,
  )
  return [
    ...payments.map((p) => p.id),
    ...declines.items.map((p) => p.paymentId),
  ]
}
export async function upload(finance, scope, kind, ref, doc, revision = 1) {
  const form = new FormData()
  const bank = kind === 'BANK'
  const fields = {
    ...scope,
    kind,
    source: bank ? 'DEMO_BANK' : scope.gateway,
    externalRef: bank ? 'BANK-' + ref : ref,
    revision: String(revision),
    format: 'JSON',
  }
  for (const [key, value] of Object.entries(fields)) form.set(key, value)
  form.set('file', new Blob([JSON.stringify(doc)]), 'evidence.json')
  const { importId } = await finance.post(
    '/imports',
    kind + '-' + ref + '-' + revision,
    form,
  )
  await until(
    'import ' + kind,
    () => finance.get('/imports/' + importId),
    (r) => {
      assert.notEqual(r.status, 'REJECTED', 'Rejected ' + kind + ' evidence')
      return r.status === 'READY'
    },
  )
  return importId
}
async function settle(finance, admin, gateway, date) {
  const scope = { gateway, businessDate: date }
  const short = gateway === upi
  const payoutRef = short ? 'UPI-10482' : 'CARD-10472-10481'
  const rows = orders.filter((row) => row.gateway === gateway)
  const net = totals(rows).net
  const job = await admin.post('/chaos/payouts', payoutRef, {
    ...scope,
    payoutRef,
    bankFault: short ? 'SHORT' : 'NONE',
  })
  const path = '/chaos/payouts/' + job.jobId
  const provider = await admin.get(path + '/provider')
  const bank = await admin.get(path + '/bank')
  assert.equal(provider.manifest.netPaise, net)
  assert.equal(bank.rows.length, 1)
  assert.equal(bank.rows[0].signedAmountPaise, short ? '117167' : net)
  const providerId = await upload(
    finance,
    scope,
    'PROVIDER',
    payoutRef,
    provider,
  )
  const bankId = await upload(finance, scope, 'BANK', payoutRef, bank)
  const { runId } = await finance.post(
    '/reconciliation/runs',
    'run-' + payoutRef,
    { ...scope, providerImportIds: [providerId], bankImportIds: [bankId] },
  )
  const run = await until(
    'reconciliation ' + gateway,
    () => finance.get('/reconciliation/runs/' + runId),
    (r) => {
      assert.notEqual(
        r.status,
        'FAILED',
        'Reconciliation failed for ' + gateway,
      )
      return r.status === 'COMPLETED'
    },
    150000,
  )
  assert.equal(run.summary.expected, provider.lines.length)
  assert.equal(run.summary.held, short ? 1 : 0)
  assert.equal(run.summary.cleared, short ? 0 : provider.lines.length)
  if (short)
    assert.ok(
      run.results.some(
        (r) => r.type === 'BANK_AMOUNT' && r.difference === '-1',
      ),
    )
  else assert.equal(run.summary.cases, 0)
}

export async function seedBusiness(environment) {
  const api = seedClient(environment)
  const date = businessDate()
  try {
    const finance = await api.login('finance')
    const initial = await finance.get('/overview')
    assert.ok(
      !initial.partial &&
        initial.payments.activity.length === 0 &&
        initial.ledger.outstandingPaise === '0' &&
        initial.ledger.bankReceivedPaise === '0',
      'Sandbox seed requires an empty generation',
    )
    const admin = await api.login('admin')
    const seedIds = await purchases(api, finance, admin)
    assert.equal(
      businessDate(),
      date,
      'Seed crossed the IST day boundary. Recreate the sandbox.',
    )
    await settle(finance, admin, card, date)
    await settle(finance, admin, upi, date)
    const report = await until(
      'settlement postings',
      () => finance.get('/overview'),
      (r) =>
        !r.partial &&
        r.ledger.outstandingPaise === '117168' &&
        r.ledger.unallocatedPaise === '117167',
    )
    verifyBaseline(report)
    return Object.freeze(seedIds)
  } finally {
    await api.close()
  }
}
