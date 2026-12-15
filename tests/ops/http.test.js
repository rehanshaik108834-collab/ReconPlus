import { randomUUID } from 'node:crypto'
import { Agent, createServer } from 'node:http'
import { connect } from 'node:net'
import { once } from 'node:events'
import { expect, test, vi } from 'vitest'
import request from 'supertest'
import { logger } from '@reconplus/observability/index.js'
import { lifecycle } from '@reconplus/observability/lifecycle.js'
import { createApp } from '../../apps/ops-api/src/http.js'
import { hash } from '../../apps/ops-api/src/auth.js'
import { register } from '../../apps/ops-api/src/failures.js'
import { overview, payment } from '../../apps/ops-api/src/views.js'
import { client } from '../../apps/ops-api/src/upstream.js'
import * as passwords from '../../infra/tools/argon.mjs'
import { requestRefund } from '../../apps/payments/src/refunds.js'
import { createApp as intake } from '../../apps/webhook-intake/src/http.js'
import { createApp as payments } from '../../apps/payments/src/http.js'
import { sign } from '@reconplus/contracts/signatures.js'

const origin = new URL('http://127.0.0.1:4000')
const token = 'b'.repeat(64)
const session = {
  host: origin.host,
  origin: origin.origin,
  cookie: 'rp_session=' + token,
  'x-csrf-token': hash('csrf:' + token),
  'idempotency-key': 'submit',
}
const id = randomUUID()
/** @param {string} [role] @param {boolean} [demo] */
function setup(role = 'viewer', demo = true) {
  const user = { id, username: role, roles: [role] }
  const saved = new Map()
  const query = vi.fn(
    async (/** @type {string} */ sql, /** @type {unknown[]} */ args) => {
      if (sql.startsWith('SELECT id,password_hash'))
        return { rows: [{ id, password_hash: 'encoded' }] }
      if (sql.startsWith('SELECT id,username')) return { rows: [user] }
      if (sql.startsWith('SELECT consumer'))
        return { rows: [{ consumer: 'ledger.clearing.v1' }] }
      if (sql.startsWith('INSERT INTO app.commands') && !saved.has(args[0]))
        saved.set(args[0], { digest: args[3] })
      if (sql.startsWith('UPDATE app.commands'))
        saved.set(args[0], {
          ...saved.get(args[0]),
          response: args[1],
          status: args[2],
        })
      if (sql.startsWith('UPDATE app.sessions s'))
        return { rows: args[0] === hash(token) ? [user] : [] }
      if (sql.startsWith('INSERT INTO app.limits'))
        return { rows: [{ attempts: 1 }] }
      if (sql.startsWith('SELECT digest')) return { rows: [saved.get(args[0])] }
      return { rows: [{ id: '1' }], command: sql, rowCount: 1 }
    },
  )
  const db = /** @type {import('pg').Pool} */ (
    /** @type {unknown} */ ({
      query,
      connect: async () => ({ query, release: () => {} }),
    })
  )
  const send = vi.fn(
    /** @param {import('../../apps/ops-api/src/upstream.js').Call} call @returns {Promise<import('../../apps/ops-api/src/upstream.js').Reply>} */ async (
      call,
    ) => ({ status: 200, body: { service: call.service }, headers: {} }),
  )
  const api = request(
    createApp({
      db,
      send,
      origin,
      life: lifecycle([]),
      log: logger('ops', 'silent'),
      demo,
    }),
  )
  return { api, send, db, query }
}
test('reject missing credentials, duplicate cookies, wrong host, cross-origin login and logout', async () => {
  const { api, send } = setup()
  await api.get('/api/v1/payments').set('x-role', 'admin').expect(401)
  await api
    .get('/api/v1/overview')
    .set({ ...session, cookie: session.cookie + '; ' + session.cookie })
    .expect(401)
  await api
    .get('/api/v1/sessions/current')
    .set({ ...session, host: 'example.test' })
    .expect(403)
  await api
    .post('/api/v1/sessions')
    .set({ ...session, origin: 'https://example.test' })
    .send({})
    .expect(403)
  await api
    .delete('/api/v1/sessions/current')
    .set({ ...session, 'x-csrf-token': '0'.repeat(64) })
    .expect(403)
  await api
    .delete('/api/v1/sessions/current')
    .set({ ...session, 'sec-fetch-site': 'cross-site' })
    .expect(403)
  const current = await api
    .get('/api/v1/sessions/current')
    .set(session)
    .expect(200)
  expect(current.body.csrfToken).toBe(session['x-csrf-token'])
  expect(current.headers['cache-control']).toBe('no-store')
  expect(send).not.toHaveBeenCalled()
})
test('separate merchant credentials from cookies and preserve callback bytes without forwarding secrets', async () => {
  const { api, send } = setup()
  const body = ' { "test": true }\n'
  await api
    .post('/api/v1/webhooks/MOCK_STRIPE')
    .set({
      ...session,
      'content-type': 'application/json',
      authorization: 'Bearer fake',
      'x-signature': 'signed',
    })
    .send(body)
    .expect(200)
  const call = send.mock.calls[0][0]
  expect(call.bytes?.toString()).toBe(body)
  expect(call.headers).toEqual({
    'content-type': 'application/json',
    'x-signature': 'signed',
  })
  await api
    .get('/api/v1/payments')
    .set({ ...session, authorization: 'Bearer fake' })
    .expect(200)
  expect(send.mock.calls[1][0]).toEqual({
    service: 'payments',
    path: '/api/v1/payments',
    headers: { authorization: 'Bearer fake' },
    bytes: undefined,
  })
  await api.get('/api/v1/payments?limit=1').set(session).expect(200)
  expect(send.mock.calls[2][0]).toMatchObject({
    token: 'merchant_token',
    path: '/api/v1/payments?limit=1',
  })
  await api
    .post('/api/v1/webhooks/MOCK_RAZORPAY')
    .send('x'.repeat(16385))
    .expect(413)
  await api.get('/api/v1/payments/%2e%2e%2finternal').set(session).expect(422)
  expect(send).toHaveBeenCalledTimes(3)
})
test.each(['viewer', 'operator', 'finance', 'admin'])(
  '%s permissions cannot be changed with headers',
  async (role) => {
    const { api, send } = setup(role)
    const headers = { ...session, 'x-role': 'admin', 'if-match': '"1"' }
    const finance = role === 'finance',
      admin = role === 'admin',
      operator = role === 'operator'
    await api
      .get('/api/v1/ledger/accounts')
      .set(headers)
      .expect(finance ? 200 : 403)
    await api
      .get('/api/v1/audit')
      .set(headers)
      .expect(admin ? 200 : 403)
    await api
      .post('/api/v1/payments/' + id + '/refunds')
      .set(headers)
      .send({ reason: 'duplicate' })
      .expect(finance ? 200 : 403)
    await api
      .post('/api/v1/exceptions/' + id + '/actions')
      .set(headers)
      .send({ action: 'acceptRisk' })
      .expect(finance ? 200 : 403)
    await api
      .post('/api/v1/chaos/clock')
      .set(headers)
      .send({ advanceMs: 100 })
      .expect(admin ? 200 : 403)
    const ordinary = setup(role)
    await ordinary.api
      .post('/api/v1/exceptions/' + id + '/actions')
      .set(headers)
      .send({ action: 'assign' })
      .expect(operator || finance ? 200 : 403)
    if (role === 'viewer') expect(send).not.toHaveBeenCalled()
  },
)
test('validation and unavailable audit prevent dispatch', async () => {
  const { api, send, query } = setup('finance')
  await api
    .post('/api/v1/payments/' + id + '/refunds')
    .set(session)
    .send({ reason: 'refund' })
    .expect(400)
  await api.post('/api/v1/imports').set(session).send('invalid').expect(400)
  await api.get('/api/v1/failures?group=unknown').set(session).expect(422)
  query.mockRejectedValue(new Error('db unavailable'))
  await api
    .post('/api/v1/reconciliation/runs')
    .set(session)
    .send({})
    .expect(503)
  expect(send).not.toHaveBeenCalled()
  const disabled = setup('admin', false)
  await disabled.api
    .post('/api/v1/chaos/scenarios')
    .set(session)
    .send({ seed: 1 })
    .expect(404)
})
test('an unavailable source stays null and money uses exact integer arithmetic', async () => {
  const result = await overview(async ({ service }) => {
    if (service === 'intake') throw new Error('offline')
    const accounts = Object.entries({
      BANK: '9007199254740993',
      UNALLOCATED: '-2',
      'RECEIVABLE:MOCK_RAZORPAY': '4',
      'RECEIVABLE:MOCK_STRIPE': '-1',
    }).map(([id, balancePaise]) => ({ id, balancePaise }))
    return {
      status: 200,
      headers: {},
      body: { accounts, netExpectedPaise: '9007199254740997' },
    }
  }, {})
  expect(result).toMatchObject({
    partial: true,
    intake: null,
    ledger: { postedNetPaise: '9007199254740994', unallocatedPaise: '2' },
    unexplainedPaise: '1',
  })
  await expect(overview(vi.fn(), { from: 'invalid' })).rejects.toThrow(
    'INVALID',
  )
  const send = vi.fn(async () => ({ status: 404, body: {}, headers: {} }))
  expect((await payment(send, id, {}, true)).status).toBe(404)
  expect(send).toHaveBeenCalledTimes(1)
})
test('only valid owner notifications enter the registry and no raw payload is copied', async () => {
  const { db, query } = setup()
  const notice = {
    type: 'DeliveryQuarantined',
    eventId: id,
    producer: 'ledger',
    sequence: 1,
    schemaVersion: 1,
    aggregateType: 'failed-delivery',
    aggregateId: id,
    occurredAt: new Date().toISOString(),
    correlationId: id,
    causationId: null,
    traceparent: null,
    data: {
      failureId: id,
      topic: 'reconplus.payments.v1',
      consumer: 'ledger.payments.v1',
      partition: 0,
      offset: '32',
      code: 'INVALID_PAYLOAD',
      payloadRef: 'ledger/' + id,
      raw: 'private',
    },
  }
  const deliver = (/** @type {unknown} */ input) =>
    register(db, {
      topic: 'reconplus.dlq.v1',
      partition: 0,
      message: {
        key: null,
        value: Buffer.from(JSON.stringify(input)),
        offset: '1',
      },
    })
  expect(await deliver({ ...notice, producer: 'payments' })).toBe(false)
  expect(await deliver({})).toBe(false)
  expect(await deliver(notice)).toEqual({
    kind: 'failure',
    id,
    version: 1,
    time: notice.occurredAt,
  })
  expect(query).toHaveBeenCalledTimes(1)
  expect(JSON.stringify(query.mock.calls)).not.toContain('private')
})
test('upstream client pools connections, refuses redirects and returns only approved headers', async () => {
  let hits = 0,
    connections = 0
  const server = createServer((req, res) => {
    hits++
    if (req.url === '/api/v1/redirect') {
      res.writeHead(307, { location: '/api/v1/ledger/accounts' })
    } else {
      res.writeHead(200, { 'set-cookie': 'private', etag: '"1"' })
    }
    res.end(
      JSON.stringify({
        host: req.headers.host,
        auth: req.headers.authorization,
      }),
    )
  })
  server.on('connection', () => connections++)
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const address = server.address()
  if (!address || typeof address === 'string') throw Error('Missing test port')
  const agent = new Agent({ keepAlive: true })
  agent.createConnection = () => connect(address.port, '127.0.0.1')
  try {
    const send = client(() => 'internal', agent)
    const params = {
      service: 'ledger',
      path: '/api/v1/ledger/accounts',
      token: 'ledger_reader',
    }
    const reply = await send(params)
    expect(reply.headers).toEqual({ etag: '"1"' })
    expect(reply.body).toEqual({ host: 'ledger:4003', auth: 'Bearer internal' })
    await send(params)
    expect(connections).toBe(1)
    await expect(
      send({ ...params, path: '/api/v1/redirect' }),
    ).rejects.toMatchObject({ code: 'UNAVAILABLE' })
    expect(hits).toBe(3)
  } finally {
    agent.destroy()
    server.close()
  }
})

test('login replaces a prior cookie and only a digest reaches the session store', async () => {
  const { api, query } = setup()
  const check = vi
    .spyOn(passwords, 'verifyPassword')
    .mockResolvedValueOnce(false)
    .mockResolvedValueOnce(true)
  try {
    const input = { username: 'viewer', password: 'test-password' }
    await api.post('/api/v1/sessions').set(session).send(input).expect(401)
    const response = await api
      .post('/api/v1/sessions')
      .set(session)
      .send(input)
      .expect(200)
    const cookie = response.headers['set-cookie'][0]
    expect(cookie).toMatch(/HttpOnly; SameSite=Strict/)
    const issued = cookie.split(';')[0].split('=')[1]
    expect(issued).not.toBe(token)
    expect(response.body.csrfToken).toBe(hash('csrf:' + issued))
    const sql = JSON.stringify(query.mock.calls)
    expect(sql).not.toContain(issued)
    expect(sql).not.toContain(input.password)
    expect(sql).toContain(hash(token))
    expect(sql).toContain(hash(issued))
  } finally {
    check.mockRestore()
  }
})
test('retry matches reordered input, rejects changed input and audits the original command', async () => {
  const { api, send, query } = setup('finance')
  const headers = { ...session, 'if-match': '"3-3"' }
  const path = '/api/v1/payments/' + id + '/refunds'
  await api
    .post(path)
    .set(headers)
    .send({ reason: 'duplicate', amountPaise: '55' })
    .expect(200)
  await api
    .post(path)
    .set(headers)
    .send({ amountPaise: '55', reason: 'duplicate' })
    .expect(200)
  await api
    .post(path)
    .set(headers)
    .send({ amountPaise: '56', reason: 'duplicate' })
    .expect(409)
  expect(send).toHaveBeenCalledTimes(1)
  expect(send.mock.calls[0][0].headers?.['idempotency-key']).toMatch(
    /^[0-9a-f]{64}$/,
  )
  expect(
    query.mock.calls
      .filter(([sql]) => sql.startsWith('INSERT INTO app.audit_events'))
      .map(([, values]) => values[6]),
  ).toEqual(['ADMITTED', 'HTTP_200', 'CACHED', 'IDEMPOTENCY_CONFLICT'])
})
test('fresh multipart boundaries preserve identity while different file bytes conflict', async () => {
  const { api, send } = setup('operator')
  const upload = (/** @type {string} */ data) =>
    api
      .post('/api/v1/imports')
      .set(session)
      .field('revision', '1')
      .attach('file', Buffer.from(data), 'proof.json')
  await upload('first').expect(200)
  await upload('first').expect(200)
  await upload('changed').expect(409)
  expect(send).toHaveBeenCalledTimes(1)
})
test('refund lock checks the current version after exact retries and before reserving funds', async () => {
  const context = {
    key: 'one',
    correlationId: id,
    merchant: 'demo',
    etag: '"3-3"',
  }
  const input = { refundRef: 'refund', reason: 'duplicate', amountPaise: '55' }
  const refundId = randomUUID()
  let exists = false
  const query = vi.fn(async (/** @type {string} */ sql) => {
    if (sql.startsWith('SELECT a.id'))
      return { rowCount: 1, rows: [{ version: 3, refund_sequence: '4' }] }
    if (sql.startsWith('SELECT * FROM app.refunds'))
      return {
        rows: exists
          ? [
              {
                id: refundId,
                merchant_ref: input.refundRef,
                reason: input.reason,
                amount_paise: input.amountPaise,
              },
            ]
          : [],
      }
    return { command: sql }
  })
  const db = /** @type {import('pg').Pool} */ (
    /** @type {unknown} */ ({
      connect: async () => ({ query, release: () => {} }),
    })
  )
  await expect(requestRefund(db, context, id, input)).rejects.toThrow('STALE')
  exists = true
  await expect(requestRefund(db, context, id, input)).resolves.toMatchObject({
    refundId,
  })
  expect(
    query.mock.calls.some(([sql]) => sql.startsWith('INSERT INTO app.refunds')),
  ).toBe(false)
})

test('replay is dispatched only to the registered consumer and resolution requires owner confirmation', async () => {
  const { api, send, query } = setup('admin')
  const path = '/api/v1/failures/' + id + '/replays'
  const headers = { ...session, 'if-match': '"QUARANTINED"' }
  const body = {
    expectedConsumer: 'ledger.clearing.v1',
    reason: 'confirmed correction',
  }
  await api
    .post(path)
    .set(headers)
    .send({ ...body, expectedConsumer: 'ledger.payments.v1' })
    .expect(422)
  expect(send).not.toHaveBeenCalled()
  send
    .mockResolvedValueOnce({
      status: 202,
      headers: {},
      body: { replayId: randomUUID(), result: 'APPLIED' },
    })
    .mockResolvedValueOnce({
      status: 200,
      headers: {},
      body: { status: 'RESOLVED' },
    })
  const first = await api.post(path).set(headers).send(body).expect(202)
  expect(first.body.auditId).toBe('1')
  expect(send.mock.calls[0][0]).toMatchObject({
    service: 'ledger',
    token: 'ledger_recovery',
    path: '/internal/v1/clearing-failures/' + id + '/replays',
  })
  expect(
    query.mock.calls.some(([sql]) =>
      sql.startsWith('UPDATE app.failed_deliveries'),
    ),
  ).toBe(true)
  await api.post(path).set(headers).send(body).expect(202)
  expect(send).toHaveBeenCalledTimes(2)
})

test('intake signature verifier accepts only the exact bytes passed through the edge', async () => {
  const { api, send } = setup()
  const gateway = 'MOCK_RAZORPAY',
    key = Buffer.alloc(32, 4)
  const save = vi.fn(async () => ({ receiptId: id, conflict: false }))
  const upstream = request(
    intake({
      log: logger('intake', 'silent'),
      life: lifecycle([]),
      keys: new Map([[gateway, new Map([['one', key]])]]),
      save,
    }),
  )
  send.mockImplementation(async (call) => {
    const result = await upstream
      .post(call.path)
      .set(call.headers ?? {})
      .send(call.bytes?.toString())
    return { status: result.status, body: result.body, headers: {} }
  })
  const bytes = JSON.stringify(
    {
      gateway,
      eventId: id,
      kind: 'CAPTURED',
      providerId: 'p_1',
      requestRef: randomUUID(),
      currency: 'INR',
      amountPaise: '200',
      occurredAt: new Date().toISOString(),
    },
    null,
    2,
  )
  const at = Math.floor(Date.now() / 1000)
  const headers = {
    'content-type': 'application/json',
    'x-key-id': 'one',
    'x-timestamp': String(at),
    'x-signature': sign(Buffer.from(bytes), at, key),
  }
  await api
    .post('/api/v1/webhooks/' + gateway)
    .set(headers)
    .send(bytes + ' ')
    .expect(401)
  await api
    .post('/api/v1/webhooks/' + gateway)
    .set(headers)
    .send(bytes)
    .expect(200)
  expect(save).toHaveBeenCalledTimes(1)
})

test('private insights require their own token and reject invalid date ranges and cursors before SQL', async () => {
  const { db, query } = setup()
  const service = request(
    payments({
      db,
      life: lifecycle([]),
      log: logger('payments', 'silent'),
      insightToken: token,
      controlToken: 'a'.repeat(64),
      recoveryToken: 'c'.repeat(64),
    }),
  )
  const path = '/internal/v1/insights'
  await service
    .get(path)
    .set('authorization', 'Bearer ' + 'a'.repeat(64))
    .expect(401)
  const auth = { authorization: 'Bearer ' + token }
  await service
    .get(path)
    .set(auth)
    .query({
      asOf: new Date().toISOString(),
      from: '2025-01-01T00:00:00Z',
      to: '2024-01-01T00:00:00Z',
    })
    .expect(422)
  await service
    .get(path + '/' + id + '?cursor=bad')
    .set(auth)
    .expect(422)
  expect(query).not.toHaveBeenCalled()
  await service
    .get(path + '/' + id)
    .set(auth)
    .expect(200)
  expect(query.mock.calls[0][1][0]).toBe(id)
})
