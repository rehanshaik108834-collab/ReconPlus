import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { pool, transaction } from '@reconplus/messaging/database.js'
import {
  apply,
  consumerName,
  handleDelivery,
} from '../../apps/ledger/src/post.js'
import { paymentEvent } from '@reconplus/contracts/payments.js'

const secret = (name) => readFileSync('/run/secrets/' + name, 'utf8')
const db = pool(
  {
    host: 'postgres',
    user: 'ledger',
    database: 'ledger_db',
    password: secret('ledger'),
  },
  (e) => assert.fail(e),
)
const one = async (sql, ...args) => (await db.query(sql, args)).rows[0]
const receivable = 'RECEIVABLE:MOCK_RAZORPAY'
function source() {
  const id = randomUUID()
  return paymentEvent.parse({
    eventId: randomUUID(),
    aggregateId: id,
    aggregateType: 'attempt',
    producer: 'payments',
    sequence: 3,
    schemaVersion: 1,
    type: 'Captured',
    occurredAt: new Date().toISOString(),
    traceparent: null,
    correlationId: randomUUID(),
    causationId: null,
    data: {
      paymentId: id,
      orderId: randomUUID(),
      orderRef: 'TINY',
      merchantId: 'demo',
      currency: 'INR',
      status: 'CAPTURED',
      gateway: 'MOCK_RAZORPAY',
      providerId: 'pay_' + id,
      amountPaise: '10',
      expectedFeePaise: '0',
      expectedTaxPaise: '0',
      feePolicyId: 'upi-demo-v1',
    },
  })
}
async function database() {
  const valid = [
    [receivable, 'DEBIT', 10, 'INR'],
    ['SALES', 'CREDIT', 10, 'INR'],
  ]
  async function manual(client, lines, seal) {
    const e = source(),
      id = randomUUID()
    await client.query(
      'INSERT INTO app.inbox(consumer,event_id,payload) VALUES ($1,$2,$3)',
      [consumerName, e.eventId, e],
    )
    await client.query(
      `INSERT INTO app.journals(id,business_key,fingerprint,kind,source_id,payment_id,gateway,provider_id,effective_at)
      VALUES ($1,$2,repeat('a',64),'CAPTURE',$3,$4,$5,$6,$7)`,
      [
        id,
        'CAPTURE:' + e.data.paymentId,
        e.eventId,
        e.data.paymentId,
        e.data.gateway,
        e.data.providerId,
        e.occurredAt,
      ],
    )
    for (const [i, line] of lines.entries())
      await client.query(
        'INSERT INTO app.postings(journal_id,line_no,account_id,side,amount,currency) VALUES($1,$2,$3,$4,$5,$6)',
        [id, i + 1, ...line],
      )
    if (seal)
      await client.query('UPDATE app.journals SET sealed=true WHERE id=$1', [
        id,
      ])
    return id
  }
  for (const [lines, seal, message] of [
    [[], true, /Empty or unbalanced/],
    [[valid[0]], true, /Empty or unbalanced/],
    [[valid[0], ['SALES', 'CREDIT', 9, 'INR']], true, /Empty or unbalanced/],
    [
      [valid[0], ['FEE_TAX', 'CREDIT', 10, 'INR']],
      true,
      /does not match source/,
    ],
    [valid, false, /Unsealed/],
  ]) {
    let finished = false
    await assert.rejects(
      transaction(db, async (c) => {
        await manual(c, lines, seal)
        finished = true
      }),
      message,
    )
    assert.equal(finished, true, 'expected rejection at COMMIT')
  }
  for (const [amt, currency, code] of [
    [0, 'INR', '23514'],
    [-1, 'INR', '23514'],
    [10, 'USD', '23503'],
  ])
    await assert.rejects(
      transaction(db, (c) =>
        manual(c, [[receivable, 'DEBIT', amt, currency]], true),
      ),
      { code },
    )
  const rollback = new Error('test rollback')
  await assert.rejects(
    transaction(db, async (c) => {
      const id = await manual(c, valid, true)
      await c.query('SET CONSTRAINTS app.balanced_journal IMMEDIATE')
      for (const [sql, code] of [
        ['UPDATE app.journals SET sealed=false WHERE id=$1', '23514'],
        ["UPDATE app.journals SET kind='CHARGES' WHERE id=$1", '42501'],
        ['DELETE FROM app.journals WHERE id=$1', '42501'],
        ['UPDATE app.postings SET amount=1 WHERE journal_id=$1', '42501'],
        ['DELETE FROM app.postings WHERE journal_id=$1', '42501'],
        [
          "INSERT INTO app.postings(journal_id,line_no,account_id,amount,side) VALUES($1,3,'FEE_TAX',10,'DEBIT')",
          '23514',
        ],
      ]) {
        await c.query('SAVEPOINT mutation')
        await assert.rejects(c.query(sql, [id]), { code })
        await c.query('ROLLBACK TO SAVEPOINT mutation')
      }
      throw rollback
    }),
    rollback,
  )
  await assert.rejects(
    transaction(db, async (c) => {
      const event = source()
      assert.equal(await apply(c, event), 'APPLIED')
      assert.equal((await c.query('SELECT FROM app.journals')).rowCount, 1)
      assert.equal((await c.query('SELECT FROM app.outbox')).rowCount, 1)
      throw rollback
    }),
    rollback,
  )
  for (const table of ['inbox', 'outbox', 'journals', 'postings'])
    assert.equal((await one('SELECT count(*) FROM app.' + table)).count, '0')
  console.log(
    'PASS deferred balance, source mapping, seal, immutable lines, currency and amount guards, inbox and outbox rollback',
  )
}
async function progress() {
  const original = source()
  const created = paymentEvent.parse({
    ...original,
    sequence: 1,
    type: 'AttemptCreated',
    data: { ...original.data, status: 'CREATED', providerId: null },
  })
  const topic = 'progress-' + randomUUID()
  const send = async (offset, event) =>
    (
      await handleDelivery(db, {
        topic,
        partition: 0,
        message: {
          offset: String(offset),
          key: Buffer.from(created.aggregateId),
          value: Buffer.from(JSON.stringify(event)),
        },
      })
    ).outcome
  assert.deepEqual(
    (await Promise.all([send(1, created), send(1, created)])).sort(),
    ['NO_CHANGE', 'REPLAY'],
  )
  assert.equal(
    await send(2, { ...created, correlationId: randomUUID() }),
    'QUARANTINED',
  )
  const pending = paymentEvent.parse({
    ...created,
    eventId: randomUUID(),
    sequence: 2,
    type: 'Pending',
    data: { ...created.data, status: 'PENDING' },
  })
  assert.equal(await send(3, pending), 'QUARANTINED')
  assert.equal(await send(3, pending), 'QUARANTINED')
  const failures = await db.query(
    'SELECT code FROM app.failed_deliveries WHERE topic=$1 ORDER BY source_offset',
    [topic],
  )
  assert.deepEqual(
    failures.rows.map((row) => row.code),
    ['IDENTITY_CONFLICT', 'DEPENDENCY_BLOCKED'],
  )
  assert.equal(
    (
      await one(
        'SELECT count(*) FROM app.inbox WHERE event_id=ANY($1::uuid[])',
        [created.eventId, pending.eventId],
      )
    ).count,
    '1',
  )
  assert.equal(
    (
      await one(
        'SELECT count(*) FROM app.journals WHERE payment_id=$1',
        created.aggregateId,
      )
    ).count,
    '0',
  )
  console.log(
    'PASS concurrent progress delivery, duplicate identity, conflicting payload and blocked successor',
  )
}
try {
  if (process.argv[2] === 'database') await database()
  else if (process.argv[2] === 'progress') await progress()
  else await (await import('./flow.mjs')).check(process.argv[2], db)
} finally {
  await db.end()
}
