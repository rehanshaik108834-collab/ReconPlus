import { readFileSync, writeFileSync } from 'node:fs'
import { randomUUID } from 'node:crypto'
import { setTimeout as sleep } from 'node:timers/promises'
import assert from 'node:assert/strict'
import { pool } from '@reconplus/messaging/database.js'
import { verify } from '@reconplus/contracts/signatures.js'
import {
  operation,
  webhook,
  commandResult,
} from '../../apps/chaos-gateway/src/contracts.js'

const secret = (name) => readFileSync('/run/secrets/' + name, 'utf8')
const db = pool(
  {
    user: 'simulator',
    password: secret('simulator'),
    host: 'postgres',
    database: 'simulator_db',
  },
  (e) => assert.fail(e),
)
const keys = new Map(
  ['gateway_upi', 'gateway_card'].map((name) => [
    name,
    Buffer.from(secret(name), 'hex'),
  ]),
)
const charge = '/internal/v1/charges',
  lookup = '/internal/v1/operations/',
  scenario = '/api/v1/chaos/scenarios',
  clock = '/api/v1/chaos/clock'
const client = 'gateway_client',
  admin = 'gateway_admin'
async function api(
  route,
  body,
  token = client,
  expected = 200,
  key = body?.requestRef ?? randomUUID(),
) {
  const headers = { 'content-type': 'application/json' }
  if (token) headers.authorization = 'Bearer ' + secret(token)
  if (key) headers['idempotency-key'] = key
  const response = await fetch('http://chaos-gateway:4005' + route, {
    headers,
    method: body ? 'POST' : 'GET',
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(10000),
  })
  const result = await response.json()
  assert.equal(response.status, expected, route + ' ' + JSON.stringify(result))
  if (expected >= 400)
    assert.equal(result.requestId, response.headers.get('x-request-id'))
  else if (expected === 202) commandResult.parse(result)
  else operation.parse(result)
  return result
}
function input(scenarioId, gateway = 'MOCK_RAZORPAY') {
  return {
    gateway,
    scenarioId,
    orderRef: 'sample',
    currency: 'INR',
    amountPaise: '120000',
    requestRef: randomUUID(),
  }
}
async function events(ref, n) {
  const deadline = Date.now() + 12000
  do {
    const list = await (await fetch('http://localhost:4002/')).json()
    const selected = list.filter((e) => JSON.parse(e.body).requestRef === ref)
    if (selected.length >= n) {
      assert.equal(selected.length, n)
      return selected.map(({ body, headers, path, status }) => {
        const payload = webhook.parse(JSON.parse(body))
        assert.equal(path, '/api/v1/webhooks/' + payload.gateway)
        const keyId =
          payload.gateway === 'MOCK_RAZORPAY' ? 'gateway_upi' : 'gateway_card'
        assert.equal(headers['x-key-id'], keyId)
        assert.ok(
          verify(
            Buffer.from(body),
            {
              timestamp: headers['x-timestamp'],
              signature: headers['x-signature'],
              keyId,
            },
            keys,
          ),
        )
        return { ...payload, status }
      })
    }
    await sleep(100)
  } while (Date.now() < deadline)
  assert.fail('Timed out waiting for callbacks')
}
async function before() {
  await api(charge, input(), null, 401)
  await api(charge, input(), admin, 401)
  await api(scenario, { seed: 1 }, client, 401)
  await api(clock, {}, client, 401)
  await api(charge, input(), client, 400, null)
  await api(charge, input(), client, 409, 'other')
  await api(charge, input(randomUUID()), client, 404)
  await api(lookup + randomUUID(), undefined, client, 404)
  for (const bad of [
    { currency: 'USD' },
    { amountPaise: '-10' },
    { amountPaise: 1 },
    { gateway: 'OTHER' },
    { callbackUrl: 'http://elsewhere' },
  ])
    await api(charge, { ...input(), ...bad }, client, 422)
  await api(scenario, { seed: 4, duplicateCount: 1000 }, admin, 422)
  console.log(
    'PASS authentication, separation of duties, request validation, missing references',
  )
  const key = randomUUID(),
    rules = { seed: 5, duplicateCount: 3, outOfOrder: true }
  const created = await api(scenario, rules, admin, 202, key)
  assert.deepEqual(await api(scenario, rules, admin, 202, key), created)
  await api(scenario, { seed: 7 }, admin, 409, key)
  const req = input(created.scenarioId)
  const replies = await Promise.all(
    Array.from({ length: 20 }, () => api(charge, req)),
  )
  for (const result of replies) assert.deepEqual(result, replies[0])
  assert.match(replies[0].providerId, /^pay_/)
  assert.equal(replies[0].status, 'CAPTURED')
  assert.equal(replies[0].method, 'UPI')
  await api(charge, { ...req, amountPaise: '1' }, client, 409)
  await api(charge, { ...req, scenarioId: undefined }, client, 409)
  assert.equal(
    (await db.query('SELECT count(*) FROM app.provider_operations')).rows[0]
      .count,
    '1',
  )
  const copies = await events(req.requestRef, 5)
  const finals = copies.filter((e) => e.kind === 'CAPTURED')
  assert.equal(finals.length, 4)
  for (const event of finals) assert.deepEqual(event, finals[0])
  assert.equal(copies[0].kind, 'CAPTURED')
  const stale = copies.find((e) => e.kind === 'PENDING')
  assert.notEqual(stale.eventId, finals[0].eventId)
  assert.ok(stale.occurredAt < finals[0].occurredAt)
  assert.deepEqual(await api(lookup + req.requestRef), replies[0])
  console.log(
    'PASS 20 concurrent requests, one charge, signed duplicates, stale pending after terminal callback',
  )
  const fail = await api(scenario, { seed: 2, failureBps: 10000 }, admin, 202)
  const exhausted = await api(charge, input(fail.scenarioId))
  const card = await api(charge, input(fail.scenarioId, 'MOCK_STRIPE'))
  assert.equal(card.status, 'FAILED')
  assert.equal(card.method, 'CARD')
  assert.match(card.providerId, /^pi_/)
  const retry = await events(card.requestRef, 2)
  assert.deepEqual(
    retry.map((e) => e.status),
    [503, 200],
  )
  assert.equal(retry[0].eventId, retry[1].eventId)
  console.log('PASS Stripe provider failure, signed HTTP retry after 503')
  const drop = await api(scenario, { seed: 0, dropBps: 10000 }, admin, 202)
  const dropped = await api(charge, input(drop.scenarioId))
  assert.equal(dropped.status, 'CAPTURED')
  assert.equal(
    (
      await db.query('SELECT state FROM app.deliveries WHERE request_ref=$1', [
        dropped.requestRef,
      ])
    ).rows[0].state,
    'DROPPED',
  )
  const delayed = await api(scenario, { seed: 1, delayMs: 3600000 }, admin, 202)
  const pending = input(delayed.scenarioId, 'MOCK_STRIPE')
  const result = await api(charge, pending)
  assert.equal(result.status, 'CAPTURED')
  await events(pending.requestRef, 0)
  writeFileSync(
    '/tmp/verification.json',
    JSON.stringify({
      pending,
      result,
      dropped,
      req,
      original: replies[0],
      exhausted,
    }),
  )
  console.log(
    'PASS intentional drop and delayed delivery queued before restart',
  )
}
async function after() {
  const { pending, result, dropped, req, original, exhausted } = JSON.parse(
    readFileSync('/tmp/verification.json', 'utf8'),
  )
  assert.deepEqual(await api(lookup + pending.requestRef), result)
  assert.deepEqual(await api(charge, pending), result)
  assert.deepEqual(await api(charge, req), original)
  assert.deepEqual(await api(lookup + dropped.requestRef), dropped)
  await events(pending.requestRef, 0)
  const key = randomUUID(),
    tick = { scenarioId: pending.scenarioId, advanceMs: 3600000 }
  const moved = await api(clock, tick, admin, 202, key)
  assert.equal(moved.offsetMs, 3600000)
  assert.deepEqual(await api(clock, tick, admin, 202, key), moved)
  await api(clock, { ...tick, advanceMs: 604800000 }, admin, 422)
  const [delivered] = await events(pending.requestRef, 1)
  assert.equal(delivered.providerId, result.providerId)
  await events(req.requestRef, 5)
  await events(dropped.requestRef, 0)
  assert.equal(
    (await db.query('SELECT count(*) FROM app.provider_operations')).rows[0]
      .count,
    '5',
  )
  console.log(
    'PASS restart persistence, idempotent clock advance and replay, no dropped or duplicate extra sends',
  )
  const ordinary = await api(charge, input())
  assert.equal(ordinary.status, 'CAPTURED')
  await events(ordinary.requestRef, 1)
  const deadline = Date.now() + 35000
  while (true) {
    const {
      rows: [delivery],
    } = await db.query(
      'SELECT state, attempts, http_status FROM app.deliveries WHERE request_ref=$1',
      [exhausted.requestRef],
    )
    if (delivery.state === 'EXHAUSTED') {
      assert.equal(delivery.attempts, 4)
      assert.equal(delivery.http_status, 503)
      break
    }
    assert.ok(Date.now() < deadline, 'delivery did not exhaust its retries')
    await sleep(250)
  }
  const attempts = await events(exhausted.requestRef, 4)
  assert.equal(new Set(attempts.map((item) => item.eventId)).size, 1)
  assert.deepEqual(await api(lookup + exhausted.requestRef), exhausted)
  console.log(
    'PASS default charge and bounded retry exhaustion with independent provider truth',
  )
}
try {
  if (process.argv[2] === 'before') await before()
  else await after()
} finally {
  await db.end()
}
