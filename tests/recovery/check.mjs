import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { randomUUID } from 'node:crypto'
import { createRequire } from 'node:module'
import { setTimeout as sleep } from 'node:timers/promises'
import { pool } from '@reconplus/messaging/database.js'
import { logger } from '@reconplus/observability/index.js'
import { webhookTopic } from '@reconplus/contracts/webhooks.js'
import { pollOne } from '../../apps/payments/src/sweeper.js'
import { consumerName } from '../../apps/payments/src/observations.js'
import { dlqTopic } from '../../apps/payments/src/failures.js'

const secret = (name) => readFileSync('/run/secrets/' + name, 'utf8')
const connect = (user) =>
  pool(
    { host: 'postgres', user, password: secret(user), database: 'payments_db' },
    (e) => assert.fail(e),
  )
const db = connect('payments'),
  owner = connect('payments_migrator')
const one = async (sql, ...args) => (await db.query(sql, args)).rows[0]
const merchant = 'Bearer ' + secret('merchant_token')
const admin = 'Bearer ' + secret('recovery_token')
const host = 'http://payments:4001'
const base = 'http://gateway-proxy:4005'
const worker = {
  db,
  log: logger('test', 'silent'),
  base,
  token: secret('gateway_client'),
  timeoutMs: 3000,
  leaseMs: 10000,
}
const later = (seconds = 70) => new Date(Date.now() + seconds * 1000)
const lookup = (id) => one('SELECT * FROM app.attempts WHERE id=$1', id)
const delivery = (id) =>
  one(
    'SELECT * FROM app.failed_deliveries WHERE payment_id=$1 ORDER BY ordinal LIMIT 1',
    id,
  )
async function until(probe, message, timeout = 45000) {
  const end = Date.now() + timeout
  do {
    const found = await probe()
    if (found) return found
    await sleep(150)
  } while (Date.now() < end)
  throw new Error(message)
}
async function pay(orderRef) {
  const r = await fetch(host + '/api/v1/payments', {
    method: 'POST',
    headers: {
      authorization: merchant,
      'content-type': 'application/json',
      'idempotency-key': randomUUID(),
    },
    body: JSON.stringify({
      orderRef,
      amountPaise: '10000',
      gateway: 'MOCK_RAZORPAY',
      currency: 'INR',
    }),
  })
  assert.equal(r.status, 202)
  const { paymentId: id } = await r.json()
  await until(
    () =>
      one(
        'SELECT FROM app.dispatch_jobs WHERE payment_id=$1 AND evidence IS NOT NULL',
        id,
      ),
    'dispatch missing',
  )
  return id
}
async function captured(id) {
  await until(
    async () => (await lookup(id)).status === 'CAPTURED',
    'capture missing',
    90000,
  )
  assert.equal((await lookup(id)).version, 3)
  assert.equal(
    (
      await one(
        "SELECT count(*) FROM app.outbox WHERE payload->>'aggregateId'=$1 AND payload->>'type'='Captured'",
        id,
      )
    ).count,
    '1',
  )
  const stats = await (await fetch(base + '/test/state')).json()
  assert.equal(stats.posts[id], 1)
}
async function eventFor(id) {
  const { evidence } = await one(
    'SELECT evidence FROM app.dispatch_jobs WHERE payment_id=$1',
    id,
  )
  const { gateway, providerId, amountPaise, currency, status, observedAt } =
    evidence
  const eventId = randomUUID(),
    cause = randomUUID()
  return {
    eventId,
    aggregateId: eventId,
    aggregateType: 'receipt',
    sequence: 1,
    schemaVersion: 1,
    type: 'WebhookVerified',
    producer: 'webhook-intake',
    traceparent: null,
    occurredAt: new Date().toISOString(),
    correlationId: randomUUID(),
    causationId: cause,
    data: {
      receiptId: eventId,
      eventId: cause,
      requestRef: id,
      gateway,
      providerId,
      amountPaise,
      currency,
      kind: status,
      occurredAt: observedAt,
    },
  }
}
async function publish(...events) {
  const { KafkaJS } = createRequire('/opt/infra/package.json')(
    '@confluentinc/kafka-javascript',
  )
  const kafka = new KafkaJS.Kafka({ kafkaJS: { brokers: ['redpanda:9092'] } })
  const producer = kafka.producer({ kafkaJS: { acks: -1 } })
  await producer.connect()
  try {
    await producer.send({
      topic: webhookTopic,
      messages: events.map((e) => ({
        key: 'MOCK_RAZORPAY:' + (e.data?.requestRef ?? randomUUID()),
        value: typeof e === 'string' ? e : JSON.stringify(e),
        partition: 0,
      })),
    })
  } finally {
    await producer.disconnect()
  }
}
async function polling() {
  const dropped = await pay('drop-lease')
  assert.equal(await pollOne(worker), false)
  await db.query(
    "UPDATE app.dispatch_jobs SET lease_token=$2,lease_until=now()+interval '1 minute' WHERE payment_id=$1",
    [dropped, randomUUID()],
  )
  assert.equal(await pollOne(worker, later()), false)
  await db.query(
    "UPDATE app.dispatch_jobs SET lease_until=now()-interval '1 second' WHERE payment_id=$1",
    [dropped],
  )
  const winners = await Promise.all(
    Array.from({ length: 6 }, () => pollOne(worker, later())),
  )
  assert.equal(winners.filter(Boolean).length, 1)
  await captured(dropped)
  const late = await eventFor(dropped)
  await publish('bad-secret-data', late, late)
  await until(
    () =>
      one(
        "SELECT FROM app.gateway_observations WHERE receipt_id=$1 AND verdict='ALREADY_APPLIED'",
        late.eventId,
      ),
    'healthy message stalled behind malformed data',
  )
  await captured(dropped)
  console.log(
    'PASS live lease exclusion, expired lease reclaimed once, late duplicate, malformed message and healthy same-partition progress',
  )

  const unavailable = await pay('drop-outage')
  assert.ok(await pollOne(worker, later(901)))
  const pending = await lookup(unavailable)
  assert.equal(pending.status, 'PENDING')
  assert.equal(pending.review_reason, 'RECOVERY_OVERDUE')
  assert.ok(
    (
      await one(
        "SELECT poll_after>now()+interval '4 minutes' AS slower FROM app.dispatch_jobs WHERE payment_id=$1",
        unavailable,
      )
    ).slower,
  )
  await sleep(1400)
  assert.ok(await pollOne(worker, later(1300)))
  await captured(unavailable)
  assert.equal((await lookup(unavailable)).review_reason, null)
  const limited = await pay('drop-throttle')
  assert.ok(await pollOne(worker, later()))
  assert.equal(await pollOne(worker, later()), false)
  assert.equal(
    (
      await one(
        'SELECT outcome FROM app.lookup_history WHERE payment_id=$1',
        limited,
      )
    ).outcome,
    'THROTTLED',
  )
  await sleep(3200)
  assert.ok(await pollOne(worker, later()))
  await captured(limited)
  const mismatch = await pay('drop-disagree')
  assert.ok(await pollOne(worker, later()))
  assert.equal((await lookup(mismatch)).review_reason, 'PROVIDER_CONFLICT')
  assert.equal(await pollOne(worker, later()), false)
  console.log(
    'PASS provider outage, 15-minute escalation, slower checks, Retry-After, mismatch review, recovery without another charge',
  )
}
async function start() {
  await polling()
  const id = await pay('drop-replay')
  await owner.query(`CREATE FUNCTION app.interrupt_delivery() RETURNS trigger LANGUAGE plpgsql AS $$
    BEGIN RAISE EXCEPTION 'test transient delivery fault' USING ERRCODE='55P03'; END $$;
    CREATE TRIGGER test_delivery BEFORE INSERT ON app.gateway_observations
    FOR EACH ROW EXECUTE FUNCTION app.interrupt_delivery()`)
  const event = await eventFor(id)
  await publish(event, await eventFor(id))
  await until(
    async () => (await delivery(id))?.status === 'RETRY',
    'transient retry missing',
  )
  assert.equal((await lookup(id)).status, 'PENDING')
  assert.equal(
    await one('SELECT FROM app.inbox WHERE event_id=$1', event.eventId),
    undefined,
  )
  console.log(
    'PASS transient callback rolled back inbox and payment, retry persisted before restart',
  )
}
const failureUrl = (id) => host + '/internal/v1/failures/' + id
async function replay(
  id,
  {
    key = randomUUID(),
    authorization = admin,
    tag = '"QUARANTINED"',
    extra = {},
    status = 202,
  } = {},
) {
  const r = await fetch(failureUrl(id) + '/replays', {
    method: 'POST',
    headers: {
      authorization,
      'idempotency-key': key,
      'content-type': 'application/json',
      'if-match': tag,
    },
    body: JSON.stringify({
      reason: 'Verify provider response',
      expectedConsumer: consumerName,
      ...extra,
    }),
  })
  assert.equal(r.status, status)
  return r.json()
}
async function verify() {
  const { id } = await one(
    "SELECT a.id FROM app.attempts a JOIN app.orders o ON a.order_id=o.id WHERE order_ref='drop-replay'",
  )
  const automatic = await pay('drop-automatic')
  const second = await until(
    () =>
      one(
        "SELECT * FROM app.failed_deliveries WHERE payment_id=$1 AND code='DEPENDENCY_BLOCKED'",
        id,
      ),
    'dependent event did not wait',
  )
  const first = await delivery(id)
  assert.equal(first.status, 'QUARANTINED')
  assert.equal(first.history.length, 4)
  assert.equal((await lookup(id)).status, 'PENDING')
  assert.equal((await replay(second.id)).result, 'DEPENDENCY_BLOCKED')
  const invalid = await one(
    "SELECT * FROM app.failed_deliveries WHERE code='INVALID_PAYLOAD'",
  )
  assert.equal(invalid.history.length, 1)
  assert.equal((await replay(invalid.id)).result, 'INVALID_PAYLOAD')
  assert.equal(
    (
      await fetch(failureUrl(first.id), {
        headers: { authorization: merchant },
      })
    ).status,
    401,
  )
  const summary = await fetch(failureUrl(first.id), {
    headers: { authorization: admin },
  })
  assert.equal(summary.status, 200)
  assert.equal(summary.headers.get('etag'), '"QUARANTINED"')
  assert.equal(Object.hasOwn(await summary.json(), 'raw_value'), false)
  await replay(first.id, { authorization: merchant, status: 401 })
  await replay(first.id, { extra: { payload: {} }, status: 422 })
  await replay(first.id, {
    extra: { expectedConsumer: 'another' },
    status: 422,
  })
  await replay(first.id, { tag: '"RESOLVED"', status: 412 })
  await replay(randomUUID(), { status: 404 })
  await owner.query('DROP TRIGGER test_delivery ON app.gateway_observations')
  const key = randomUUID()
  const results = await Promise.all(
    Array.from({ length: 5 }, () => replay(first.id, { key })),
  )
  assert.equal(new Set(results.map((r) => r.replayId)).size, 1)
  assert.equal(results[0].result, 'APPLIED')
  await replay(first.id, {
    key,
    extra: { reason: 'changed reason' },
    status: 409,
  })
  assert.equal(
    (await replay(first.id, { tag: '"RESOLVED"' })).result,
    'ALREADY_PROCESSED',
  )
  assert.equal((await replay(second.id)).result, 'ALREADY_APPLIED')
  assert.equal(
    (
      await one(
        "SELECT count(*) FROM app.replay_requests WHERE failure_id=$1 AND actor='payments-recovery'",
        first.id,
      )
    ).count,
    '2',
  )
  await captured(id)
  await until(
    async () =>
      (
        await one(
          'SELECT count(*) FROM app.outbox WHERE topic=$1 AND published_at IS NOT NULL',
          dlqTopic,
        )
      ).count === '3',
    'DLQ publish missing',
  )
  const rows = (
    await db.query('SELECT payload FROM app.outbox WHERE topic=$1', [dlqTopic])
  ).rows
  assert.doesNotMatch(
    JSON.stringify(rows),
    /bad-secret-data|raw_value|providerId|amountPaise/,
  )
  assert.equal(
    (
      await one(
        "SELECT count(*) FROM app.failed_deliveries WHERE status='QUARANTINED'",
      )
    ).count,
    '1',
  )
  console.log(
    'PASS persisted retries after worker kill, DLQ redaction, dependency block, authorization, immutable payload, idempotent audited replay',
  )
  const ids = [automatic]
  for (let start = 1; start < 100; start += 10) {
    ids.push(
      ...(await Promise.all(
        Array.from({ length: Math.min(10, 100 - start) }, (_, i) => {
          const n = start + i
          const prefix = n < 20 ? 'drop-' : n < 50 ? 'four-' : ''
          return pay(prefix + 'batch-' + n)
        }),
      )),
    )
  }
  assert.equal(new Set(ids).size, 100)
  await captured(automatic)
  const age = await one(
    `SELECT extract(epoch FROM h.checked_at-j.pending_since) AS age FROM app.lookup_history h JOIN app.dispatch_jobs j USING(payment_id) WHERE h.payment_id=$1 AND h.outcome='APPLIED'`,
    automatic,
  )
  assert.ok(Number(age.age) >= 60 && Number(age.age) < 90)
  console.log(
    'PASS real-time sweep after ' + age.age + ' seconds without resubmission',
  )
  await until(
    async () =>
      (
        await one(
          "SELECT count(*) FROM app.attempts WHERE id=ANY($1::uuid[]) AND version=3 AND status='CAPTURED' AND review_reason IS NULL",
          ids,
        )
      ).count === '100',
    'batch did not converge',
    90000,
  )
  const recovered = await one(
    `SELECT count(*) AS total, count(DISTINCT payment_id) AS payments,
     max(extract(epoch FROM checked_at-pending_since)) AS slowest
     FROM app.lookup_history JOIN app.dispatch_jobs USING(payment_id)
     WHERE payment_id=ANY($1::uuid[]) AND outcome='APPLIED'`,
    ids,
  )
  assert.equal(recovered.total, '20')
  assert.equal(recovered.payments, '20')
  assert.ok(Number(recovered.slowest) < 90)
  const captures = await one(
    `SELECT count(*) AS total,count(DISTINCT payload->>'aggregateId') AS payments FROM app.outbox
    WHERE payload->>'type'='Captured' AND payload->>'aggregateId'=ANY($1::text[])`,
    ids,
  )
  assert.deepEqual(captures, { total: '100', payments: '100' })
  const stats = await (await fetch(base + '/test/state')).json()
  assert.ok(ids.every((id) => stats.posts[id] === 1))
  const intake = pool(
    {
      host: 'postgres',
      user: 'intake',
      password: secret('intake'),
      database: 'intake_db',
    },
    (e) => assert.fail(e),
  )
  try {
    const {
      rows: [counts],
    } = await intake.query(
      `SELECT count(*) AS receipts, count(duplicates) AS repeated,sum(duplicates) AS extra
      FROM app.receipts r LEFT JOIN app.receipt_replays d ON r.id=d.receipt_id
      WHERE normalized->>'requestRef'=ANY($1::text[])`,
      [ids],
    )
    assert.deepEqual(counts, { receipts: '80', repeated: '30', extra: '90' })
  } finally {
    await intake.end()
  }
  console.log(
    'PASS 100 unique captures, 90 redundant callbacks, 20 recoveries, slowest ' +
      recovered.slowest +
      ' seconds',
  )
  if (process.argv.includes('--ledger')) {
    const report = async (path) => {
      const r = await fetch('http://ledger:4003/api/v1/ledger/' + path, {
        headers: { authorization: 'Bearer ' + secret('ledger_reader') },
      })
      assert.equal(r.status, 200)
      return r.json()
    }
    const controls = await until(async () => {
      const result = await report('controls')
      return result.complete && result
    }, 'ledger gap after mixed scenario')
    assert.deepEqual(controls.expected, controls.posted)
    assert.ok(controls.expected.count >= 100)
    const batch = new Set(ids)
    const captures = new Set(),
      fees = new Set()
    let cursor
    do {
      const page = await report(
        'journals?limit=80' + (cursor ? '&cursor=' + cursor : ''),
      )
      for (const j of page.items) {
        if (!batch.has(j.paymentId)) continue
        const seen = j.kind === 'CAPTURE' ? captures : fees
        assert.equal(seen.has(j.paymentId), false)
        assert.equal(j.debitPaise, j.creditPaise)
        assert.equal(j.debitPaise, j.kind === 'CAPTURE' ? '10000' : '236')
        seen.add(j.paymentId)
      }
      cursor = page.nextCursor
    } while (cursor)
    assert.deepEqual(captures, batch)
    assert.deepEqual(fees, batch)
    assert.equal((await report('trial-balance')).driftPaise, '0')
    console.log(
      'PASS 100 unique capture journals and 100 charge journals, zero drift, complete payment evidence',
    )
  }
}
try {
  if (process.argv[2] === 'start') await start()
  else await verify()
} finally {
  await Promise.all([db.end(), owner.end()])
}
