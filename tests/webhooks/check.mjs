import assert from 'node:assert/strict'
import { readFileSync, writeFileSync } from 'node:fs'
import { randomUUID } from 'node:crypto'
import { setTimeout as sleep } from 'node:timers/promises'
import { pool } from '@reconplus/messaging/database.js'
import { sign } from '@reconplus/contracts/signatures.js'

const secret = (name) => readFileSync('/run/secrets/' + name, 'utf8')
const connect = (user) =>
  pool(
    { user, host: 'postgres', database: user + '_db', password: secret(user) },
    (e) => assert.fail(e),
  )
const intake = connect('intake'),
  payments = connect('payments')
const merchant = { authorization: 'Bearer ' + secret('merchant_token') }
const api = 'http://payments:4001/api/v1/payments'
const file = '/tmp/offline.json'

async function until(probe, message) {
  const end = Date.now() + 65000
  do {
    const result = await probe()
    if (result) return result
    await sleep(200)
  } while (Date.now() < end)
  throw new Error(message)
}
async function pay(orderRef, gateway = 'MOCK_RAZORPAY') {
  const result = await fetch(api, {
    method: 'POST',
    headers: {
      ...merchant,
      'idempotency-key': randomUUID(),
      'content-type': 'application/json',
    },
    body: JSON.stringify({
      orderRef,
      gateway,
      currency: 'INR',
      amountPaise: '120000',
    }),
  })
  assert.equal(result.status, 202)
  return (await result.json()).paymentId
}
async function lookup(id) {
  const r = await fetch(api + '/' + id, { headers: merchant })
  assert.equal(r.status, 200)
  return r.json()
}
async function terminal(id, status = 'CAPTURED') {
  const result = await until(
    async () => {
      const r = await lookup(id)
      return r.status === status && r
    },
    'expected ' + status + ' for ' + id,
  )
  assert.deepEqual(
    result.history.map((row) => row.to),
    ['CREATED', 'PENDING', status],
  )
  assert.equal(result.version, 3)
  assert.ok(result.providerId)
  const {
    rows: [order],
  } = await payments.query('SELECT status FROM app.orders WHERE id=$1', [
    result.orderId,
  ])
  assert.equal(order.status, status === 'CAPTURED' ? 'PAID' : 'OPEN')
  const job = await payments.query(
    `SELECT completed_at IS NOT NULL AS done, poll_after, last_error
     FROM app.dispatch_jobs WHERE payment_id=$1`,
    [id],
  )
  assert.deepEqual(job.rows, [
    { done: true, poll_after: null, last_error: null },
  ])
  return result
}
async function receipt(id) {
  return until(
    async () =>
      (
        await intake.query(
          "SELECT * FROM app.receipts WHERE normalized->>'requestRef'=$1 AND normalized->>'kind'<>'PENDING'",
          [id],
        )
      ).rows[0],
    'receipt missing',
  )
}
async function post(
  raw,
  status = 200,
  delta = 0,
  keyId = 'gateway_upi',
  headers = {},
) {
  const ts = Math.floor(Date.now() / 1000) + delta
  const r = await fetch(
    'http://webhook-intake:4002/api/v1/webhooks/MOCK_RAZORPAY',
    {
      method: 'POST',
      body: raw,
      headers: {
        ...headers,
        'content-type': 'application/json',
        'x-signature': sign(raw, ts, Buffer.from(secret(keyId), 'hex')),
        'x-timestamp': String(ts),
        'x-key-id': keyId,
      },
    },
  )
  assert.equal(r.status, status)
  return r.json()
}
async function observation(ref, verdict) {
  await until(
    async () =>
      (
        await payments.query(
          'SELECT 1 FROM app.gateway_observations WHERE request_ref=$1 AND verdict=$2',
          [ref, verdict],
        )
      ).rowCount,
    'missing ' + verdict,
  )
}
async function normal() {
  const ref = await pay('duplicates')
  const result = await terminal(ref)
  const row = await receipt(ref)
  assert.deepEqual(JSON.parse(row.raw_bytes), row.normalized)
  await observation(ref, 'NO_CHANGE')
  await until(
    async () =>
      Number(
        (
          await intake.query(
            'SELECT duplicates FROM app.receipt_replays WHERE receipt_id=$1',
            [row.id],
          )
        ).rows[0]?.duplicates,
      ) === 4,
    'expected four extra copies',
  )
  assert.equal((await lookup(ref)).status, 'CAPTURED')
  const event = (
    await payments.query(
      "SELECT payload FROM app.outbox WHERE payload->>'type'='Captured'",
    )
  ).rows
  assert.equal(event.length, 1)
  assert.equal(event[0].payload.causationId, row.id)
  assert.equal(event[0].payload.data.providerId, result.providerId)
  console.log(
    'PASS five signed copies, one capture, stale PENDING ignored, history, order and causation',
  )
  await post(row.raw_bytes, 401, 0, 'gateway_card')
  await post(row.raw_bytes, 401, -360)
  const change = (fields) =>
    Buffer.from(JSON.stringify({ ...row.normalized, ...fields }))
  await post(change({ amountPaise: '1' }), 409)
  assert.equal(
    (await intake.query('SELECT count(*) FROM app.delivery_conflicts')).rows[0]
      .count,
    '1',
  )
  assert.equal(
    (await intake.query('SELECT count(*) FROM app.receipts')).rows[0].count,
    '2',
  )
  const concurrent = change({ eventId: randomUUID() })
  const ids = await Promise.all(
    Array.from({ length: 12 }, async () => (await post(concurrent)).receiptId),
  )
  assert.equal(new Set(ids).size, 1)
  const {
    rows: [evidence],
  } = await intake.query(
    `SELECT r.normalized, r.raw_bytes, p.duplicates,
        (SELECT count(*)::int FROM app.outbox WHERE event_id=r.id) AS publications
     FROM app.receipts r JOIN app.receipt_replays p ON p.receipt_id=r.id WHERE r.id=$1`,
    [ids[0]],
  )
  assert.equal(evidence.duplicates, '11')
  assert.equal(evidence.publications, 1)
  assert.deepEqual(evidence.raw_bytes, concurrent)
  assert.deepEqual(evidence.normalized, JSON.parse(concurrent.toString()))
  await observation(ref, 'ALREADY_APPLIED')
  await post(change({ eventId: randomUUID(), amountPaise: '1' }))
  await observation(ref, 'EVIDENCE_CONFLICT')
  await post(change({ eventId: randomUUID(), kind: 'FAILED' }))
  await observation(ref, 'TERMINAL_CONFLICT')
  const guarded = await terminal(ref)
  assert.equal(guarded.reviewReason, 'PROVIDER_CONFLICT')
  const unknown = randomUUID()
  await post(change({ eventId: randomUUID(), requestRef: unknown }))
  await observation(unknown, 'UNKNOWN_REFERENCE')
  console.log(
    'PASS wrong provider key, expired signature, changed duplicate, concurrent replay, unknown reference and conflicting evidence',
  )
  await terminal(await pay('card', 'MOCK_STRIPE'))
  const decline = await pay('decline')
  const failed = await terminal(decline, 'FAILED')
  const declinedReceipt = await receipt(decline)
  await post(
    Buffer.from(
      JSON.stringify({
        ...declinedReceipt.normalized,
        eventId: randomUUID(),
        kind: 'CAPTURED',
      }),
    ),
  )
  await observation(decline, 'TERMINAL_CONFLICT')
  const retry = await fetch(
    'http://payments:4001/api/v1/orders/' + failed.orderId + '/attempts',
    {
      method: 'POST',
      headers: {
        ...merchant,
        'idempotency-key': randomUUID(),
        'content-type': 'application/json',
      },
      body: JSON.stringify({
        priorPaymentId: decline,
        gateway: 'MOCK_RAZORPAY',
      }),
    },
  )
  assert.equal(retry.status, 409)
  await terminal(decline, 'FAILED')
  console.log('PASS disputed decline blocks another charge')
  await terminal(await pay('crash'))
  console.log(
    'PASS card capture, decline, callback while charge response withheld',
  )
  const review = await pay('review')
  await until(
    async () => (await lookup(review)).status === 'PENDING',
    'review dispatch',
  )
  await post(change({ eventId: randomUUID(), requestRef: review }))
  await observation(review, 'PROVIDER_ID_REUSED')
  await fetch('http://localhost:4005/test/respond/review', { method: 'POST' })
  await until(
    async () =>
      (
        await payments.query(
          'SELECT 1 FROM app.dispatch_jobs WHERE payment_id=$1 AND evidence IS NOT NULL',
          [review],
        )
      ).rowCount,
    'missing late HTTP evidence',
  )
  const blocked = await lookup(review)
  assert.equal(blocked.status, 'PENDING')
  assert.equal(blocked.reviewReason, 'PROVIDER_CONFLICT')
  assert.equal(blocked.providerId, null)
  console.log(
    'PASS reused provider ID flagged and late HTTP response cannot erase review',
  )
  const late = await pay('late-conflict')
  await terminal(late)
  await fetch('http://localhost:4005/test/respond/late-conflict', {
    method: 'POST',
  })
  await until(
    async () => (await lookup(late)).reviewReason === 'PROVIDER_CONFLICT',
    'missing review for late decline',
  )
  await terminal(late)
  console.log(
    'PASS conflicting HTTP decline after signed capture flags review without reversing payment',
  )
}
async function offline() {
  const ref = await pay('offline')
  const row = await receipt(ref)
  assert.equal((await lookup(ref)).status, 'PENDING')
  const {
    rows: [item],
  } = await intake.query(
    'SELECT published_at FROM app.outbox WHERE event_id=$1',
    [row.id],
  )
  assert.equal(item.published_at, null)
  const eventId = randomUUID()
  const raw = JSON.stringify({ ...row.normalized, eventId })
  await assert.rejects(
    post(Buffer.from(raw), 200, 0, 'gateway_upi', {
      'x-test-interrupt': 'after-commit',
    }),
    (err) => ['UND_ERR_SOCKET', 'ECONNRESET'].includes(err.cause?.code),
  )
  const saved = await intake.query(
    'SELECT id FROM app.receipts r JOIN app.outbox o ON o.event_id=r.id WHERE r.provider_event_id=$1 AND o.published_at IS NULL',
    [eventId],
  )
  assert.equal(saved.rowCount, 1)
  writeFileSync(file, JSON.stringify({ ref, receiptId: saved.rows[0].id, raw }))
  console.log(
    'PASS broker offline, receipt and outbox committed before crash without HTTP acknowledgment',
  )
}
async function restored(ref) {
  await terminal(ref)
  for (const db of [intake, payments])
    await until(
      async () =>
        (await db.query('SELECT 1 FROM app.outbox WHERE published_at IS NULL'))
          .rowCount === 0,
      'unpublished events',
    )
  const captures = await payments.query(
    "SELECT payload->>'aggregateId' AS id FROM app.outbox WHERE payload->>'type'='Captured'",
  )
  assert.equal(captures.rowCount, 5)
  assert.equal(new Set(captures.rows.map((r) => r.id)).size, 5)
  console.log(
    'PASS automatic recovery and both outboxes acknowledged with one capture per successful payment',
  )
}
try {
  const mode = process.argv[2]
  if (mode === 'normal') await normal()
  else if (mode === 'offline') await offline()
  else {
    const { ref, raw, receiptId } = JSON.parse(readFileSync(file, 'utf8'))
    if (mode === 'replay') {
      assert.equal((await post(Buffer.from(raw))).receiptId, receiptId)
      console.log('PASS durable replay after intake process kill')
    } else if (mode === 'restored') await restored(ref)
    else if (mode === 'db-down') {
      await post(Buffer.from(raw), 503)
      console.log('PASS unavailable database rejected acknowledgment')
    } else assert.fail(mode)
  }
} finally {
  await Promise.all([intake.end(), payments.end()])
}
