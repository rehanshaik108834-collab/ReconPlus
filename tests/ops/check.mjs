import { request } from 'node:http'
import assert from 'node:assert/strict'
import { randomUUID, createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { pool } from '@reconplus/messaging/database.js'
import { sign } from '@reconplus/contracts/signatures.js'
import { until, publish } from '../ledger/flow.mjs'
const secret = (name) => readFileSync('/run/secrets/' + name, 'utf8')
const host = '127.0.0.1:4000',
  origin = 'http://' + host
async function call(
  path,
  expected = 200,
  headers = {},
  body,
  method = body === undefined ? 'GET' : 'POST',
) {
  const bytes =
    body === undefined
      ? undefined
      : Buffer.isBuffer(body)
        ? body
        : Buffer.from(JSON.stringify(body))
  const result = await new Promise((resolve, reject) => {
    const req = request(
      {
        hostname: 'ops-api',
        port: 4000,
        path: '/api/v1' + path,
        method,
        signal: AbortSignal.timeout(35000),
        headers: {
          host,
          origin,
          ...(bytes
            ? {
                'content-type': 'application/json',
                'content-length': bytes.length,
              }
            : {}),
          ...headers,
        },
      },
      async (res) => {
        try {
          const chunks = []
          for await (const chunk of res) chunks.push(chunk)
          const raw = Buffer.concat(chunks).toString()
          resolve({
            body: raw ? JSON.parse(raw) : null,
            headers: res.headers,
            status: res.statusCode,
          })
        } catch (e) {
          reject(e)
        }
      },
    )
    req.on('error', reject)
    req.end(bytes)
  })
  assert.equal(
    result.status,
    expected,
    method +
      ' ' +
      path +
      ' gave ' +
      result.status +
      ' ' +
      (result.body?.code ?? ''),
  )
  assert.equal(result.headers['cache-control'], 'no-store')
  return result
}
async function login(username) {
  const { headers, body } = await call(
    '/sessions',
    200,
    {},
    { username, password: secret('ops_' + username) },
  )
  const [cookie] = headers['set-cookie']
  assert.match(cookie, /HttpOnly/)
  assert.match(cookie, /SameSite=Strict/)
  assert.deepEqual(body.user.roles, [username])
  const session = {
    cookie: cookie.split(';')[0],
    'x-csrf-token': body.csrfToken,
  }
  assert.deepEqual((await call('/sessions/current', 200, session)).body, body)
  return session
}
const write = (session) => ({ ...session, 'idempotency-key': randomUUID() })
async function check(db, owner) {
  const hashes = (await db.query('SELECT password_hash FROM app.users')).rows
  assert.equal(new Set(hashes.map((r) => r.password_hash)).size, 4)
  assert.ok(hashes.every((r) => r.password_hash.startsWith('$argon2id$')))
  await call('/payments', 401, { 'x-role': 'admin' })
  await call('/sessions', 403, { origin: 'https://other.example' }, {})
  await call(
    '/sessions',
    401,
    {},
    { username: 'viewer', password: 'incorrect' },
  )
  const viewer = await login('viewer'),
    operator = await login('operator'),
    admin = await login('admin'),
    finance = await login('finance')
  const token = viewer.cookie.split('=')[1]
  const digest = createHash('sha256').update(token).digest('hex')
  assert.equal(
    (await db.query('SELECT 1 FROM app.sessions WHERE token_hash=$1', [digest]))
      .rowCount,
    1,
  )
  await call('/ledger/accounts', 403, { ...admin, 'x-role': 'finance' })
  await call('/ledger/accounts', 200, finance)
  await call('/audit', 403, operator)
  await call('/chaos/scenarios', 403, write(finance), { seed: 1 })
  await call(
    '/chaos/scenarios',
    403,
    { ...write(admin), 'x-csrf-token': 'bad' },
    { seed: 1 },
  )
  const scenario = await call('/chaos/scenarios', 202, write(admin), {
    seed: 1,
  })
  assert.deepEqual(
    (await call('/jobs/' + scenario.body.jobId, 200, viewer)).body,
    scenario.body,
  )
  await call('/exceptions/' + randomUUID() + '/actions', 403, write(operator), {
    action: 'acceptRisk',
    reason: 'manual review',
  })
  console.log(
    'PASS login, session digest, origin, CSRF, independent roles and job status',
  )
  const gateway = 'MOCK_RAZORPAY',
    currency = 'INR',
    amountPaise = '25000'
  const checkout = { gateway, amountPaise, currency, orderRef: 'OPS-01' }
  await call('/payments', 401, viewer, checkout)
  const merchant = write({
    authorization: 'Bearer ' + secret('merchant_token'),
  })
  const created = await call('/payments', 202, merchant, checkout)
  const id = created.body.paymentId,
    path = '/payments/' + id
  const captured = await until(async () => {
    const r = await call(path, 200, viewer)
    return r.body.status === 'CAPTURED' && r
  }, 'payment pending')
  assert.ok(captured.headers.etag)
  assert.ok(captured.body.settlements)
  const hook = Buffer.from(
    JSON.stringify(
      {
        eventId: randomUUID(),
        requestRef: id,
        gateway,
        providerId: captured.body.providerId,
        kind: 'CAPTURED',
        amountPaise,
        currency,
        occurredAt: new Date().toISOString(),
      },
      null,
      2,
    ),
  )
  const timestamp = Math.floor(Date.now() / 1000)
  const signed = {
    'x-key-id': 'gateway_upi',
    'x-timestamp': String(timestamp),
    'x-signature': sign(
      hook,
      timestamp,
      Buffer.from(secret('gateway_upi'), 'hex'),
    ),
  }
  await call(
    '/webhooks/' + gateway,
    401,
    signed,
    Buffer.concat([hook, Buffer.from(' ')]),
  )
  const receipt = await call('/webhooks/' + gateway, 200, signed, hook)
  assert.deepEqual(
    (await call('/webhooks/' + gateway, 200, signed, hook)).body,
    receipt.body,
  )
  const refund = {
    refundRef: 'R-OPS',
    amountPaise: '100',
    reason: 'Order correction',
  }
  const correlation = randomUUID()
  const key = {
    ...write(finance),
    'if-match': captured.headers.etag,
    'x-correlation-id': correlation,
  }
  await call(path + '/refunds', 403, write(operator), refund)
  await call(path + '/refunds', 400, write(finance), refund)
  const original = await call(path + '/refunds', 202, key, refund)
  assert.deepEqual(
    (await call(path + '/refunds', 202, key, refund)).body,
    original.body,
  )
  await call(path + '/refunds', 409, key, { ...refund, amountPaise: '200' })
  await call(path + '/refunds', 412, write(key), {
    ...refund,
    refundRef: 'R-OPS-2',
  })
  await until(
    async () =>
      (await call('/refunds/' + original.body.refundId, 200, viewer)).body
        .status === 'SUCCEEDED',
    'refund did not finish',
  )
  const overview = (await call('/overview', 200, viewer)).body
  assert.equal(overview.partial, false)
  assert.equal(overview.payments.capturedPaise, amountPaise)
  assert.equal(overview.payments.refundedPaise, '100')
  assert.ok(BigInt(overview.intake.duplicates) >= 1n)
  assert.equal(overview.ledger.driftPaise, '0')
  await until(async () => {
    const { body } = await call(path + '/timeline', 200, viewer)
    return (
      body.items.some((i) => i.kind === 'REFUND') &&
      body.journals.some((j) => j.kind === 'CAPTURE') &&
      body.settlements.items.length
    )
  }, 'missing timeline links')
  await call(path + '/timeline?cursor=invalid', 422, viewer)
  console.log(
    'PASS merchant and raw signatures, refund concurrency fence, overview and timeline',
  )
  const scope = { gateway, businessDate: '2024-02-15' }
  const run = await call('/reconciliation/runs', 202, write(operator), {
    ...scope,
    providerImportIds: [],
    bankImportIds: [],
  })
  await call('/reconciliation/runs/' + run.body.runId, 200, viewer)
  async function upload(headers) {
    const form = new FormData()
    for (const [k, v] of Object.entries({
      ...scope,
      kind: 'BANK',
      source: 'DEMO_BANK',
      revision: '1',
      externalRef: 'ops',
      format: 'JSON',
    }))
      form.set(k, v)
    form.set('file', new Blob(['{"rows":[]}']), 'statement.json')
    const req = new Request('http://localhost', { method: 'POST', body: form })
    return call(
      '/imports',
      202,
      { ...headers, 'content-type': req.headers.get('content-type') },
      Buffer.from(await req.arrayBuffer()),
    )
  }
  const importKey = write(operator)
  const uploaded = await upload(importKey)
  assert.deepEqual((await upload(importKey)).body, uploaded.body)
  await call('/imports/' + uploaded.body.importId, 200, viewer)
  const badEventId = randomUUID()
  await publish([{ eventId: badEventId, aggregateId: randomUUID() }])
  const failure = await until(
    async () =>
      (await call('/failures?group=ledger.payments.v1', 200, viewer)).body
        .items[0],
    'missing failure',
  )
  assert.equal(failure.status, 'QUARANTINED')
  assert.equal(failure.eventId, badEventId)
  assert.ok(!JSON.stringify(failure).includes('payload'))
  const failurePath = '/failures/' + failure.id
  const item = await call(failurePath, 200, viewer)
  const replay = {
    reason: 'recheck invalid evidence',
    expectedConsumer: failure.consumer,
  }
  const recovery = { ...write(admin), 'if-match': item.headers.etag }
  await call(failurePath + '/replays', 403, write(finance), replay)
  await call(failurePath + '/replays', 422, recovery, {
    ...replay,
    expectedConsumer: 'recon.facts.v1',
  })
  const result = await call(failurePath + '/replays', 202, recovery, replay)
  assert.ok(result.body.auditId)
  assert.deepEqual(
    (await call(failurePath + '/replays', 202, recovery, replay)).body,
    result.body,
  )
  assert.equal(
    (await db.query('SELECT count(*) FROM app.replay_requests')).rows[0].count,
    '1',
  )
  const events = (await call('/audit?correlationId=' + correlation, 200, admin))
    .body.items
  for (const status of [
    'ADMITTED',
    'HTTP_202',
    'CACHED',
    'IDEMPOTENCY_CONFLICT',
    'HTTP_412',
  ])
    assert.ok(events.some((e) => e.result === status))
  assert.ok(!JSON.stringify(events).includes(finance.cookie.split('=')[1]))
  await assert.rejects(db.query('DELETE FROM app.audit_events'), {
    code: '42501',
  })
  console.log(
    'PASS runs, file retries, DLQ registration, scoped replay and append-only audit',
  )
  const mixed = await call('/chaos/scenarios', 202, write(admin), {
    seed: 42,
    failureBps: 5000,
    duplicateCount: 1,
    outOfOrder: true,
  })
  const batch = {
    gateway: 'MOCK_STRIPE',
    scenarioId: mixed.body.scenarioId,
    count: 8,
  }
  const route = '/chaos/bursts',
    burstKey = write(admin)
  await call(route, 403, write(operator), batch)
  await call(route, 404, write(admin), { ...batch, scenarioId: randomUUID() })
  for (const count of [0, 101, 1.5])
    await call(route, 422, write(admin), { ...batch, count })
  const [first, duplicate] = await Promise.all(
    [1, 2].map(() => call(route, 202, burstKey, batch)),
  )
  assert.deepEqual(first.body, duplicate.body)
  await call(route, 409, burstKey, { ...batch, count: 7 })
  await call('/jobs/' + first.body.jobId, 403, viewer)
  const second = await call(route, 202, write(admin), batch)
  assert.notEqual(second.body.jobId, first.body.jobId)
  const results = []
  for (const {
    body: { jobId },
  } of [first, second]) {
    const job = await until(async () => {
      const { body } = await call('/jobs/' + jobId, 200, admin)
      return body.status === 'COMPLETED' && body
    }, 'burst did not finish')
    assert.equal(job.items.length, 8)
    assert.equal(job.captured + job.failed, 8)
    assert.ok(job.captured > 0 && job.failed > 0)
    results.push(job.items.map((i) => i.status))
  }
  assert.deepEqual(results[0], results[1])
  console.log(
    'PASS burst scope, bounds, duplicate admission, idempotency conflict and repeatable mixed outcomes',
  )
  await owner.query("DELETE FROM app.user_roles WHERE role='operator'")
  await call('/exceptions', 403, operator)
  await owner.query(
    "UPDATE app.sessions SET last_seen=now()-interval '31 minutes' WHERE token_hash=$1",
    [digest],
  )
  await call('/sessions/current', 401, viewer)
  await call('/sessions/current', 204, admin, undefined, 'DELETE')
  await call('/sessions/current', 401, admin)
  for (let i = 0; i < 6; i++)
    await call(
      '/sessions',
      i === 5 ? 429 : 401,
      {},
      { username: 'nobody', password: 'wrong' },
    )
  console.log(
    'PASS role removal, idle expiry, revoked cookies and login throttling',
  )
}
if (process.argv[2] === 'outage') {
  const session = await login('viewer')
  const { body } = await call('/overview', 200, session)
  assert.ok(
    body.partial && body.ledger === null && body.payments && body.intake,
  )
  console.log('PASS explicit partial response during ledger outage')
} else {
  const connect = (user) =>
    pool(
      { host: 'postgres', user, database: 'ops_db', password: secret(user) },
      (e) => assert.fail(e),
    )
  const db = connect('ops'),
    owner = connect('ops_migrator')
  try {
    await check(db, owner)
  } finally {
    await Promise.all([db.end(), owner.end()])
  }
}
