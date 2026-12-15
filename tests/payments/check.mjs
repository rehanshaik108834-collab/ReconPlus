import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { readFileSync, writeFileSync } from 'node:fs'
import { setTimeout as wait } from 'node:timers/promises'
import { pool } from '@reconplus/messaging/database.js'
import { admission, detail } from '../../apps/payments/src/contracts.js'

const secret = (name) => readFileSync('/run/secrets/' + name, 'utf8')
function database(user) {
  return pool(
    { host: 'postgres', database: user + '_db', user, password: secret(user) },
    (error) => assert.fail(error),
  )
}
const db = database('payments'),
  provider = database('simulator')
const path = '/api/v1/payments'
const token = secret('merchant_token')
const stats = () =>
  fetch('http://localhost:4005/test/state').then((r) => r.json())
const input = (orderRef, gateway = 'MOCK_RAZORPAY') => ({
  orderRef,
  gateway,
  amountPaise: '120000',
  currency: 'INR',
})
async function api(
  route,
  body,
  key = randomUUID(),
  expected = body ? 202 : 200,
  credential = token,
) {
  const headers = { 'content-type': 'application/json' }
  if (credential) headers.authorization = 'Bearer ' + credential
  if (key) headers['idempotency-key'] = key
  const r = await fetch('http://payments:4001' + route, {
    headers,
    method: body ? 'POST' : 'GET',
    body: body && JSON.stringify(body),
    signal: AbortSignal.timeout(30000),
  })
  const data = await r.json()
  assert.ok(
    [expected].flat().includes(r.status),
    route + ' returned ' + r.status + ' ' + JSON.stringify(data),
  )
  if (r.status >= 400) {
    assert.equal(data.requestId, r.headers.get('x-request-id'))
    assert.equal(
      r.headers.get('content-type').split(';')[0],
      'application/problem+json',
    )
  } else if (r.status === 202) {
    admission.parse(data)
    assert.equal(data.statusUrl, r.headers.get('location'))
  } else if (data.paymentId) detail.parse(data)
  return data
}
async function until(work, reason) {
  const deadline = Date.now() + 35000
  do {
    const result = await work()
    if (result) return result
    await wait(150)
  } while (Date.now() < deadline)
  assert.fail(reason)
}
const dispatched = (payment) =>
  until(async () => {
    const r = await api(payment.statusUrl)
    return r.providerId && r
  }, 'provider reference missing')
async function single(payment) {
  const id = payment.paymentId
  const { rows } = await provider.query(
    'SELECT provider_id FROM app.provider_operations WHERE request_ref=$1',
    [id],
  )
  assert.equal(rows.length, 1)
  assert.equal((await stats()).posts[id], 1)
  const retrieved = await api(payment.statusUrl)
  assert.equal(retrieved.providerId, rows[0].provider_id)
  assert.equal(retrieved.status, 'PENDING')
  assert.deepEqual(
    retrieved.history.map((h) => h.to),
    ['CREATED', 'PENDING'],
  )
  assert.equal(retrieved.reviewReason, null)
}
async function before() {
  await api(path, undefined, null, 401, null)
  await api(path, input('bad'), randomUUID(), 401, 'a'.repeat(64))
  await api(path, input('bad'), null, 400)
  for (const bad of [
    { merchantId: 'other' },
    { amountPaise: 100 },
    { amountPaise: '-1' },
    { currency: 'USD' },
    { gateway: 'bogus' },
  ])
    await api(path, { ...input('bad'), ...bad }, randomUUID(), 422)
  await api(path + '/bogus', undefined, null, 422)
  await api(path + '/' + randomUUID(), undefined, null, 404)
  await api(path + '?limit=101', undefined, null, 422)
  await api(path + '?cursor=broken', undefined, null, 422)
  assert.equal((await api(path)).items.length, 0)
  console.log('PASS authorization, scope, validation and missing resources')
  const key = randomUUID()
  const responses = await Promise.all(
    Array.from({ length: 100 }, () => api(path, input('burst'), key)),
  )
  const first = responses[0]
  for (const r of responses) assert.deepEqual(r, first)
  await dispatched(first)
  await single(first)
  await api(path, input('other'), key, 409)
  await api(path, input('burst'), randomUUID(), 409)
  await api(
    '/api/v1/orders/' + first.orderId + '/attempts',
    { priorPaymentId: first.paymentId, gateway: 'MOCK_STRIPE' },
    randomUUID(),
    409,
  )
  for (const table of ['orders', 'attempts', 'idempotency', 'dispatch_jobs'])
    assert.equal(
      (await db.query('SELECT count(*)::int n FROM app.' + table)).rows[0].n,
      1,
    )
  assert.equal(
    (await provider.query('SELECT count(*) FROM app.provider_operations'))
      .rows[0].count,
    '1',
  )
  const outbox = await db.query(
    'SELECT payload FROM app.outbox ORDER BY sequence',
  )
  assert.deepEqual(
    outbox.rows.map((r) => r.payload.type),
    ['AttemptCreated', 'Pending'],
  )
  assert.equal(outbox.rows[0].payload.data.expectedFeePaise, '2400')
  assert.equal(outbox.rows[0].payload.data.expectedTaxPaise, '432')
  assert.equal(
    outbox.rows[1].payload.correlationId,
    outbox.rows[0].payload.correlationId,
  )
  console.log(
    'PASS 100 concurrent checkout requests, one response identity, one attempt, one provider POST, one charge and two outbox events',
  )
  const contenders = await Promise.all(
    Array.from({ length: 10 }, () =>
      api(path, input('competing'), randomUUID(), [202, 409]),
    ),
  )
  assert.equal(contenders.filter((r) => r.paymentId).length, 1)
  const declined = await api(path, input('decline'))
  const failed = await dispatched(declined)
  assert.equal(failed.status, 'FAILED')
  assert.deepEqual(
    failed.history.map((h) => h.to),
    ['CREATED', 'PENDING', 'FAILED'],
  )
  const retryRoute = '/api/v1/orders/' + declined.orderId + '/attempts'
  const attempt = { priorPaymentId: declined.paymentId, gateway: 'MOCK_STRIPE' }
  const retries = await Promise.all(
    Array.from({ length: 5 }, () =>
      api(retryRoute, attempt, randomUUID(), [202, 409]),
    ),
  )
  const accepted = retries.filter((r) => r.paymentId)
  assert.equal(accepted.length, 1)
  assert.equal((await dispatched(accepted[0])).gateway, 'MOCK_STRIPE')
  await single(accepted[0])
  const ids = new Set()
  let cursor
  do {
    const page = await api(
      path + '?limit=1' + (cursor ? '&cursor=' + cursor : ''),
    )
    assert.equal(page.items.length, 1)
    assert.ok(!ids.has(page.items[0].paymentId))
    ids.add(page.items[0].paymentId)
    cursor = page.nextCursor
  } while (cursor)
  assert.equal(ids.size, 4)
  assert.equal(
    (await api(path + '?gateway=MOCK_RAZORPAY&status=FAILED&orderRef=decline'))
      .items.length,
    1,
  )
  console.log(
    'PASS competing keys, definitive decline, concurrent explicit retry, filters and pagination',
  )
  const mismatch = await api(path, input('mismatch'))
  await until(
    async () =>
      (await api(mismatch.statusUrl)).reviewReason === 'PROVIDER_CONFLICT',
    'no conflict flag',
  )
  assert.equal((await api(mismatch.statusUrl)).providerId, null)
  const missed = await api(path, input('before-commit'))
  await dispatched(missed)
  // Both now() values came from the original PENDING transaction. A second
  // dispatch must not restart the 60-second recovery deadline.
  const schedule = await db.query(
    `SELECT j.runs, j.pending_since=o.created_at AS anchored,
            j.poll_after=j.pending_since+interval '60 seconds' AS scheduled
     FROM app.dispatch_jobs j JOIN app.state_history h USING (payment_id)
     JOIN app.outbox o USING (event_id)
     WHERE j.payment_id=$1 AND h.to_state='PENDING'`,
    [missed.paymentId],
  )
  assert.deepEqual(schedule.rows, [
    { runs: 2, anchored: true, scheduled: true },
  ])
  const counters = await stats()
  assert.equal(counters.posts[missed.paymentId], 2)
  assert.equal(counters.lookups[missed.paymentId], 1)
  assert.equal(
    (
      await provider.query(
        'SELECT count(*) FROM app.provider_operations WHERE request_ref=$1',
        [missed.paymentId],
      )
    ).rows[0].count,
    '1',
  )
  console.log(
    'PASS failure before charge, lookup miss and same-reference retry',
  )
  const timed = await api(path, input('timeout'))
  await until(
    async () => (await api(timed.statusUrl)).reviewReason === 'OUTCOME_UNKNOWN',
    'missing timeout flag',
  )
  await dispatched(timed)
  await single(timed)
  assert.ok((await stats()).lookups[timed.paymentId] >= 1)
  console.log(
    'PASS conflicting evidence blocked and lost charge response recovered by lookup',
  )
  const crash = await api(path, input('crash'))
  await until(
    async () => (await stats()).committed,
    'charge did not reach provider',
  )
  writeFileSync('/tmp/check.json', JSON.stringify({ crash, first, key }))
}
async function after() {
  const { crash, first, key } = JSON.parse(
    readFileSync('/tmp/check.json', 'utf8'),
  )
  await fetch('http://localhost:4005/test/release', { method: 'POST' })
  assert.deepEqual(await api(path, input('burst'), key), first)
  await dispatched(crash)
  await single(crash)
  assert.ok((await stats()).lookups[crash.paymentId] >= 1)
  await single(first)
  assert.equal(
    (await provider.query('SELECT count(*) FROM app.provider_operations'))
      .rows[0].count,
    '8',
  )
  console.log(
    'PASS abrupt restart after provider commit, lease recovery and durable idempotency replay',
  )
  const mixed = await Promise.all(
    Array.from({ length: 16 }, (_, i) =>
      i === 5
        ? api(path, input('wrong-order'), key, 409)
        : api(path, input('group-' + i)),
    ),
  )
  assert.equal(
    new Set(mixed.filter((r) => r.paymentId).map((r) => r.paymentId)).size,
    15,
  )
  for (const [i, result] of mixed.entries()) {
    if (i !== 5)
      assert.equal((await api(result.statusUrl)).orderRef, 'group-' + i)
  }
  console.log(
    'PASS concurrent independent orders retain their own responses alongside a conflicting key',
  )
}
try {
  if (process.argv[2] === 'before') await before()
  else await after()
} finally {
  await Promise.all([db.end(), provider.end()])
}
