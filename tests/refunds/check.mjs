import assert from 'node:assert/strict'
import { randomUUID, createHash, randomBytes } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { pool, transaction } from '@reconplus/messaging/database.js'
import { apply } from '../../apps/ledger/src/post.js'
import { request, until, pay, merchant, api, publish } from '../ledger/flow.mjs'

const origin = 'http://payments:4001'
const client = 'merchant_token'
const provider = 'http://chaos-gateway:4005/internal/v1/'
const connect = (user, database) =>
  pool(
    {
      host: 'postgres',
      database,
      user,
      password: readFileSync('/run/secrets/' + user, 'utf8'),
    },
    (e) => assert.fail(e),
  )
const db = connect('ledger', 'ledger_db'),
  payments = connect('payments', 'payments_db'),
  owner = connect('payments_migrator', 'payments_db')
const get = (id) => request(merchant + '/' + id, client)
const input = (amountPaise = '10000') => ({
  refundRef: randomUUID(),
  amountPaise,
  reason: 'Returned item',
})
const endpoint = (id) => merchant + '/' + id + '/refunds'
const submit = (id, body = input(), key = randomUUID(), status = 202) =>
  request(endpoint(id), client, status, body, { 'idempotency-key': key })
const read = (r) => request(origin + r.statusUrl, client)
const settled = async (r, status = 'SUCCEEDED', timeout = 30000) => {
  const result = await until(
    async () => {
      const row = await read(r)
      return row.status === status && row
    },
    'Refund missing ' + status,
    timeout,
  )
  assert.deepEqual(
    result.history.map((h) => h.to),
    ['REQUESTED', 'PENDING', status],
  )
  assert.equal(result.reviewReason, null)
  assert.ok(result.providerId)
  return result
}
const report = (id, at) =>
  request(api + 'controls?paymentId=' + id + (at ? '&asOf=' + at : ''))
async function booked(id, count) {
  return until(async () => {
    const result = await report(id)
    return (
      result.complete &&
      result.posted.count === 1 &&
      result.posted.refundCount === count &&
      result
    )
  }, 'Missing or incorrect ledger posting for ' + id)
}
const journals = async (id) =>
  (await request(api + 'journals?paymentId=' + id)).items
const sale = (name, gateway = 'MOCK_RAZORPAY') =>
  pay('refund-' + name, gateway, '120000')
async function validation() {
  const id = await sale('duplicates')
  const body = input(),
    key = randomUUID()
  await request(endpoint(id), 'ledger_reader', 401, body)
  await request(endpoint(id), client, 400, body)
  for (const bad of [
    { amountPaise: 5 },
    { amountPaise: '0' },
    { amountPaise: '-5' },
    { amountPaise: '00' },
    { amountPaise: '9223372036854775808' },
    { reason: ' ' },
    { reason: 'a'.repeat(257) },
    { refundRef: 'a b' },
    { currency: 'INR' },
  ])
    await submit(id, { ...body, ...bad }, randomUUID(), 422)
  await submit(randomUUID(), body, key, 404)
  await submit(id, input('120001'), randomUUID(), 409)
  const original = await booked(id, 0)
  assert.equal(original.expected.netPaise, '117168')
  // Model a payout that cleared the full original receivable at this cutoff.
  const paidOut = BigInt(original.posted.netPaise)
  const requests = await Promise.all(
    Array.from({ length: 10 }, () => submit(id, body, key)),
  )
  const r = requests[0]
  for (const response of requests) assert.deepEqual(response, r)
  assert.equal(r.status, 'REQUESTED')
  assert.equal(r.statusUrl, '/api/v1/refunds/' + r.refundId)
  await request(origin + r.statusUrl, 'ledger_reader', 401)
  const second = randomBytes(32).toString('hex')
  await owner.query(
    "INSERT INTO app.merchants(id,credential_hash) VALUES('second',$1)",
    [createHash('sha256').update(second).digest('hex')],
  )
  const headers = { authorization: 'Bearer ' + second, 'idempotency-key': key }
  await request(origin + r.statusUrl, client, 404, undefined, headers)
  await request(endpoint(id), client, 404, body, headers)
  const success = await settled(r)
  assert.deepEqual(await submit(id, body, key), r)
  await submit(id, { ...body, reason: 'Changed' }, key, 409)
  await submit(id, body, randomUUID(), 409)
  await submit(id, input('120000'), randomUUID(), 409)
  const current = await get(id)
  assert.equal(current.refundablePaise, '110000')
  assert.equal(current.refunds.length, 1)
  assert.equal(current.status, 'CAPTURED')
  assert.equal(current.version, 3)
  assert.equal(
    (
      await payments.query('SELECT status FROM app.orders WHERE id=$1', [
        current.orderId,
      ])
    ).rows[0].status,
    'PAID',
  )
  await until(
    async () =>
      (
        await payments.query(
          "SELECT FROM app.gateway_observations WHERE request_ref=$1 AND verdict='NO_CHANGE'",
          [r.refundId],
        )
      ).rowCount,
    'Stale callback missing',
  )
  const controls = await booked(id, 1)
  assert.equal(controls.posted.netPaise, '107168')
  assert.equal(controls.posted.feePaise, '2400')
  assert.equal(controls.posted.taxPaise, '432')
  assert.deepEqual(controls.expected, controls.posted)
  assert.deepEqual((await report(id, original.asOf)).posted, original.posted)
  assert.equal(BigInt(controls.posted.netPaise) - paidOut, -10000n)
  const events = await payments.query(
    `SELECT payload FROM app.outbox WHERE partition_key=$1 ORDER BY sequence`,
    [id],
  )
  assert.deepEqual(
    events.rows.map(({ payload }) => payload.sequence),
    [1, 2, 3, 4, 5, 6],
  )
  assert.deepEqual(
    events.rows.slice(2).map(({ payload }) => payload.type),
    ['Captured', 'RefundRequested', 'RefundPending', 'RefundSucceeded'],
  )
  assert.equal(events.rows.at(-1).payload.data.signedGrossPaise, '-10000')
  assert.ok(events.rows.every(({ payload }) => !('reason' in payload.data)))
  const entries = await journals(id)
  assert.equal(entries.length, 3)
  const reverse = entries.find((j) => j.kind === 'REFUND')
  assert.equal(reverse.reversalOf, entries.find((j) => j.kind === 'CAPTURE').id)
  assert.equal(reverse.refundId, r.refundId)
  assert.equal(reverse.providerId, success.providerId)
  assert.deepEqual(reverse.postings, [
    { accountId: 'SALES_RETURNS', side: 'DEBIT', amountPaise: '10000' },
    {
      accountId: 'RECEIVABLE:MOCK_RAZORPAY',
      side: 'CREDIT',
      amountPaise: '10000',
    },
  ])
  const posted = await until(
    async () =>
      (
        await db.query(
          'SELECT payload FROM app.outbox WHERE partition_key=$1 AND published_at IS NOT NULL',
          [reverse.businessKey],
        )
      ).rows[0],
    'Missing JournalPosted',
  )
  assert.equal(posted.payload.data.reversalOf, reverse.reversalOf)
  assert.equal(posted.payload.data.refundId, r.refundId)
  console.log(
    'PASS validation, merchant isolation, concurrent idempotency, partial refund, unchanged historical cutoff, duplicate and stale callbacks, linked journal and net 107168',
  )
  return { id, r }
}
async function race() {
  const id = await sale('race', 'MOCK_STRIPE')
  const results = await Promise.all(
    [1, 2].map(async () => {
      const response = await fetch(endpoint(id), {
        method: 'POST',
        headers: {
          authorization:
            'Bearer ' + readFileSync('/run/secrets/merchant_token', 'utf8'),
          'content-type': 'application/json',
          'idempotency-key': randomUUID(),
        },
        body: JSON.stringify(input('70000')),
      })
      return { status: response.status, body: await response.json() }
    }),
  )
  assert.deepEqual(results.map((r) => r.status).sort(), [202, 409])
  assert.equal((await get(id)).refundablePaise, '50000')
  const first = results.find((r) => r.status === 202).body
  const second = await submit(id, input('50000'))
  await Promise.all([settled(first), settled(second)])
  await submit(id, input('1'), randomUUID(), 409)
  const payment = await get(id)
  assert.equal(payment.refundablePaise, '0')
  const report = await booked(id, 2)
  assert.equal(report.posted.netPaise, '-2832')
  const gatewayBody = {
    orderRef: payment.orderRef,
    currency: 'INR',
    gateway: payment.gateway,
    chargeProviderId: payment.providerId,
    requestRef: first.refundId,
    amountPaise: '70000',
  }
  const send = (body, status) =>
    request(provider + 'refunds', 'gateway_client', status, body, {
      'idempotency-key': body.requestRef,
    })
  const saved = await send(gatewayBody, 200)
  assert.deepEqual(
    saved,
    await request(provider + 'operations/' + first.refundId, 'gateway_client'),
  )
  await send({ ...gatewayBody, amountPaise: '1' }, 409)
  await send(
    { ...gatewayBody, requestRef: randomUUID(), amountPaise: '1' },
    409,
  )
  await send(
    { ...gatewayBody, requestRef: randomUUID(), chargeProviderId: 'pay_wrong' },
    409,
  )
  await assert.rejects(
    payments.query(
      `INSERT INTO app.refunds(id,payment_id,gateway,merchant_ref,key_hash,correlation_id,amount_paise,reason)
 VALUES($1,$2,'MOCK_STRIPE','excess','unique',$1,1,'Excess')`,
      [randomUUID(), id],
    ),
    { code: '23514' },
  )
  const {
    rows: [{ payload }],
  } = await db.query(
    "SELECT payload FROM app.inbox WHERE payload->'data'->>'refundId'=$1 AND payload->>'type'='RefundSucceeded'",
    [first.refundId],
  )
  for (const [change, message] of [
    [{}, /exceed capture/],
    [{ orderId: randomUUID() }, /Unmatched refund/],
  ]) {
    const forged = {
      ...payload,
      eventId: randomUUID(),
      data: {
        ...payload.data,
        providerId: 're_' + randomUUID(),
        refundId: randomUUID(),
        ...change,
      },
    }
    await assert.rejects(
      transaction(db, (c) => apply(c, forged)),
      message,
    )
  }
  assert.equal((await journals(id)).length, 4)
  console.log(
    'PASS concurrent 70000 on 120000, exact remainder, nonrefundable fees, gateway replay, database and ledger caps, wrong order rejected',
  )
}
async function recovery() {
  const declinedCharge = await request(
    merchant,
    client,
    202,
    {
      orderRef: 'decline',
      gateway: 'MOCK_RAZORPAY',
      currency: 'INR',
      amountPaise: '120000',
    },
    { 'idempotency-key': randomUUID() },
  )
  await until(
    async () => (await get(declinedCharge.paymentId)).status === 'FAILED',
    'Declined charge missing',
  )
  await submit(declinedCharge.paymentId, input(), randomUUID(), 409)
  const lostPost = await sale('before-commit')
  const retried = await submit(lostPost)
  await settled(retried)
  const retryStats = await (
    await fetch('http://gateway-proxy:4005/test/state')
  ).json()
  assert.equal(retryStats.lookups[retried.refundId], 1)
  assert.equal(retryStats.posts[retried.refundId], 2)
  await booked(lostPost, 1)
  console.log(
    'PASS declined charge rejected, lookup miss before resubmission with the same refund reference',
  )
  const declined = await sale('decline')
  const failed = await submit(declined, input('120000'))
  await settled(failed, 'FAILED')
  assert.equal((await get(declined)).refundablePaise, '120000')
  await until(
    async () =>
      (
        await db.query(
          "SELECT FROM app.inbox WHERE payload->'data'->>'refundId'=$1 AND payload->>'type'='RefundFailed'",
          [failed.refundId],
        )
      ).rowCount,
    'Missing failed event',
  )
  assert.equal((await journals(declined)).length, 2)
  const mismatch = await sale('drop-conflict')
  const held = await submit(mismatch)
  await until(
    async () => (await read(held)).reviewReason === 'PROVIDER_CONFLICT',
    'Conflicting evidence not flagged',
  )
  assert.equal((await read(held)).status, 'PENDING')
  await submit(mismatch, input('1'), randomUUID(), 409)
  const timeout = await sale('drop-timeout')
  const r = await submit(timeout, input('120000'))
  await until(
    async () => (await read(r)).reviewReason === 'OUTCOME_UNKNOWN',
    'Timeout missing',
  )
  await submit(timeout, input('1'), randomUUID(), 409)
  await settled(r)
  await booked(timeout, 1)
  const stats = await (
    await fetch('http://gateway-proxy:4005/test/state')
  ).json()
  assert.equal(stats.posts[r.refundId], 1)
  assert.equal(stats.lookups[r.refundId], 1)
  console.log(
    'PASS definite decline releases reservation without posting, conflicting evidence held, timeout after provider commit recovered by lookup only',
  )
}
async function replay({ id, r }) {
  const {
    rows: [{ payload }],
  } = await db.query(
    "SELECT payload FROM app.inbox WHERE payload->'data'->>'refundId'=$1 AND payload->>'type'='RefundSucceeded'",
    [r.refundId],
  )
  const fresh = { ...payload, eventId: randomUUID() }
  const altered = {
    ...fresh,
    eventId: randomUUID(),
    data: { ...fresh.data, amountPaise: '1', signedGrossPaise: '-1' },
  }
  await publish([payload, payload, fresh, altered])
  await until(
    async () =>
      (
        await db.query(
          "SELECT FROM app.failed_deliveries WHERE source_event_id=$1 AND code='BUSINESS_CONFLICT'",
          [altered.eventId],
        )
      ).rowCount,
    'Changed movement not quarantined',
  )
  assert.equal(
    (await db.query('SELECT FROM app.inbox WHERE event_id=$1', [fresh.eventId]))
      .rowCount,
    1,
  )
  assert.equal((await journals(id)).length, 3)
  assert.equal((await report(id)).complete, false)
  assert.equal((await request(api + 'trial-balance')).balanced, true)
  console.log(
    'PASS repeated and new event IDs, changed movement quarantined, exactly one refund posting and balanced books',
  )
}
try {
  const lost = await sale('drop-lost')
  const dropped = await submit(lost)
  const example = await validation()
  await race()
  await recovery()
  await settled(dropped, 'SUCCEEDED', 85000)
  await booked(lost, 1)
  assert.equal(
    (
      await payments.query(
        'SELECT FROM app.gateway_observations WHERE request_ref=$1',
        [dropped.refundId],
      )
    ).rowCount,
    0,
  )
  assert.equal(
    (
      await payments.query(
        "SELECT evidence->>'source' AS source FROM app.refunds WHERE id=$1",
        [dropped.refundId],
      )
    ).rows[0].source,
    'LOOKUP',
  )
  console.log('PASS lost callback confirmed after scheduled provider lookup')
  assert.equal((await request(api + 'controls')).complete, true)
  await replay(example)
} finally {
  await Promise.all([payments.end(), db.end(), owner.end()])
}
