import { createRequire } from 'node:module'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { setTimeout as sleep } from 'node:timers/promises'
import { paymentTopic } from '@reconplus/contracts/webhooks.js'
import { ledgerTopic } from '@reconplus/contracts/payments.js'

const token = (name) => 'Bearer ' + readFileSync('/run/secrets/' + name, 'utf8')
const api = 'http://ledger:4003/api/v1/ledger/'
const merchant = 'http://payments:4001/api/v1/payments'
async function request(
  url,
  secret = 'ledger_reader',
  status = 200,
  body,
  headers = {},
) {
  const response = await fetch(url, {
    method: body ? 'POST' : 'GET',
    body: body ? JSON.stringify(body) : undefined,
    headers: {
      authorization: token(secret),
      'content-type': 'application/json',
      ...headers,
    },
    signal: AbortSignal.timeout(10000),
  })
  assert.equal(response.status, status, url + ' returned ' + response.status)
  return response.json()
}
async function until(probe, message, timeout = 30000) {
  const end = Date.now() + timeout
  do {
    const item = await probe()
    if (item) return item
    await sleep(150)
  } while (Date.now() < end)
  throw new Error(message)
}
async function pay(orderRef, gateway, amountPaise) {
  const { paymentId } = await request(
    merchant,
    'merchant_token',
    202,
    { orderRef, gateway, amountPaise, currency: 'INR' },
    { 'idempotency-key': randomUUID() },
  )
  await until(
    async () =>
      (await request(merchant + '/' + paymentId, 'merchant_token')).status ===
      'CAPTURED',
    'capture missing',
  )
  return paymentId
}
export { request, until, pay, publish, merchant, api }
async function omission() {
  await request(api + 'accounts', 'merchant_token', 401)
  await request(api + 'trial-balance', 'ledger_recovery', 401)
  await request(
    'http://payments:4001/internal/v1/capture-controls',
    'ledger_reader',
    401,
  )
  for (const path of [
    'journals?cursor=bad',
    'trial-balance?asOf=yesterday',
    'journals?limit=0',
    'controls?paymentId=no',
    'accounts?amount=1',
  ])
    await request(api + path, 'ledger_reader', 422)
  const id = await pay('SALE-1200', 'MOCK_RAZORPAY', '120000')
  const trial = await request(api + 'trial-balance')
  assert.equal(trial.balanced, true)
  assert.equal(trial.debitPaise, '0')
  const report = await request(api + 'controls')
  assert.equal(report.complete, false)
  assert.deepEqual(report.examples, [
    { paymentId: id, code: 'MISSING_JOURNAL' },
  ])
  assert.equal(report.expected.netPaise, '117168')
  console.log(
    'PASS auth and invalid inputs, missing capture detected despite balanced empty books',
  )
}
async function posted(db) {
  const trial = await until(async () => {
    const result = await request(api + 'trial-balance')
    return result.debitPaise === '122832' && result
  }, 'capture journals not posted')
  assert.equal(trial.creditPaise, '122832')
  assert.equal(trial.debitBalancePaise, '120000')
  assert.equal(trial.creditBalancePaise, '120000')
  assert.equal(trial.driftPaise, '0')
  const balances = Object.fromEntries(
    trial.accounts.map((a) => [a.id, a.balancePaise]),
  )
  assert.deepEqual(balances, {
    SALES: '-120000',
    SALES_RETURNS: '0',
    BANK: '0',
    UNALLOCATED: '0',
    PROCESSING_FEE: '2400',
    FEE_TAX: '432',
    'RECEIVABLE:MOCK_RAZORPAY': '117168',
    'RECEIVABLE:MOCK_STRIPE': '0',
  })
  const report = await request(api + 'controls')
  assert.equal(report.complete, true)
  assert.deepEqual(report.expected, report.posted)
  const page = await request(api + 'journals?limit=1')
  const last = await request(api + 'journals?limit=1&cursor=' + page.nextCursor)
  assert.equal(last.nextCursor, null)
  assert.notEqual(last.items[0].id, page.items[0].id)
  const { paymentId, sourceId, effectiveAt } = page.items[0]
  const cutoff = new Date(Date.parse(effectiveAt) - 1).toISOString()
  assert.equal((await request(api + 'journals?asOf=' + cutoff)).items.length, 0)
  assert.equal(
    (await request(api + 'trial-balance?asOf=' + cutoff)).debitPaise,
    '0',
  )
  assert.equal(
    (await request(api + 'controls?asOf=' + cutoff)).expected.count,
    0,
  )
  assert.equal(
    (await request(api + 'journals?paymentId=' + paymentId + '&account=SALES'))
      .items[0].kind,
    'CAPTURE',
  )
  assert.equal(
    (
      await request(
        api + 'journals?paymentId=' + paymentId + '&account=FEE_TAX',
      )
    ).items[0].postings.length,
    3,
  )
  const messages = await until(async () => {
    const rows = (
      await db.query(
        'SELECT payload,partition_key FROM app.outbox WHERE topic=$1 AND published_at IS NOT NULL',
        [ledgerTopic],
      )
    ).rows
    return rows.length === 2 && rows
  }, 'journal confirmations missing')
  for (const { payload, partition_key } of messages) {
    assert.equal(payload.type, 'JournalPosted')
    assert.equal(payload.causationId, sourceId)
    assert.equal(payload.data.paymentId, paymentId)
    assert.equal(payload.data.debitPaise, payload.data.creditPaise)
    assert.equal(partition_key, payload.data.businessKey)
  }
  console.log(
    'PASS worked example, debit and credit totals, net receivable, date cutoff, pagination, controls and confirmations',
  )
}
async function publish(events) {
  const { KafkaJS } = createRequire('/opt/infra/package.json')(
    '@confluentinc/kafka-javascript',
  )
  const kafka = new KafkaJS.Kafka({ kafkaJS: { brokers: ['redpanda:9092'] } })
  const producer = kafka.producer({ kafkaJS: { acks: -1 } })
  await producer.connect()
  try {
    await producer.send({
      topic: paymentTopic,
      messages: events.map((e) => ({
        key: e.aggregateId,
        value: JSON.stringify(e),
        partition: 0,
      })),
    })
  } finally {
    await producer.disconnect()
  }
}
async function replay(db) {
  const original = (
    await db.query(
      "SELECT payload FROM app.inbox WHERE payload->>'type'='Captured'",
    )
  ).rows[0].payload
  const fresh = { ...original, eventId: randomUUID() }
  const changed = {
    ...original,
    eventId: randomUUID(),
    data: {
      ...original.data,
      amountPaise: '10000',
      expectedFeePaise: '200',
      expectedTaxPaise: '36',
    },
  }
  const other = randomUUID()
  const reused = {
    ...original,
    eventId: randomUUID(),
    aggregateId: other,
    data: { ...original.data, paymentId: other },
  }
  const failedId = randomUUID()
  const failed = {
    ...original,
    eventId: randomUUID(),
    aggregateId: failedId,
    type: 'Failed',
    data: { ...original.data, paymentId: failedId, status: 'FAILED' },
  }
  await publish([original, original, fresh, changed, reused, failed])
  await until(
    async () =>
      (
        await db.query('SELECT 1 FROM app.inbox WHERE event_id=$1', [
          failed.eventId,
        ])
      ).rowCount === 1,
    'failed event missing after conflict',
  )
  assert.equal(
    (
      await db.query(
        "SELECT 1 FROM app.inbox WHERE payload->>'type'='Captured'",
      )
    ).rowCount,
    2,
  )
  assert.equal((await db.query('SELECT 1 FROM app.journals')).rowCount, 2)
  assert.equal((await db.query('SELECT 1 FROM app.postings')).rowCount, 5)
  assert.equal(
    (await db.query('SELECT 1 FROM app.outbox WHERE topic=$1', [ledgerTopic]))
      .rowCount,
    2,
  )
  const conflicts = await db.query(
    "SELECT id FROM app.failed_deliveries WHERE code='BUSINESS_CONFLICT' AND status='QUARANTINED'",
  )
  assert.equal(conflicts.rowCount, 2)
  const path = 'http://ledger:4003/internal/v1/failures/' + conflicts.rows[0].id
  await request(path, 'ledger_reader', 401)
  const result = await request(
    path + '/replays',
    'ledger_recovery',
    202,
    {
      reason: 'Recheck changed movement',
      expectedConsumer: 'ledger.payments.v1',
    },
    { 'idempotency-key': randomUUID(), 'if-match': '"QUARANTINED"' },
  )
  assert.equal(result.result, 'BUSINESS_CONFLICT')
  assert.equal((await request(api + 'controls')).complete, false)
  const tiny = await pay('CARD-TINY', 'MOCK_STRIPE', '1')
  await until(
    async () =>
      (await request(api + 'journals?paymentId=' + tiny)).items.length === 1,
    'zero fee journal missing',
  )
  const balance = await request(api + 'accounts')
  assert.equal(
    balance.items.find((a) => a.id === 'RECEIVABLE:MOCK_STRIPE').balancePaise,
    '1',
  )
  assert.equal(
    (await request(api + 'controls?paymentId=' + tiny)).complete,
    true,
  )
  console.log(
    'PASS restart, identical and new-ID replay, changed or reused movement quarantine, failed attempt ignored, isolated card and zero-fee posting',
  )
}
export async function check(stage, db) {
  if (stage === 'omission') return omission()
  if (stage === 'posted') return posted(db)
  if (stage === 'replay') return replay(db)
  assert.equal(stage, 'offline')
  const error = await request(api + 'controls', 'ledger_reader', 503)
  assert.equal(error.retryable, true)
  assert.equal((await request(api + 'trial-balance')).balanced, true)
  console.log(
    'PASS payments offline gives explicit controls outage while ledger reads stay available',
  )
}
