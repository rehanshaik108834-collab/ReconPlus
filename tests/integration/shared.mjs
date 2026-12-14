import { test, before, after } from 'node:test'
import assert from 'node:assert/strict'
import { randomUUID, randomBytes } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { setTimeout as sleep } from 'node:timers/promises'
import { createRequire } from 'node:module'
import { pool, transaction } from '@reconplus/messaging/database.js'
import {
  acquire,
  consumeOnce,
  enqueue,
  relayBatch,
  relayOne,
} from '@reconplus/messaging/delivery.js'
import {
  durableBatches,
  publisher,
  subscriber,
} from '@reconplus/messaging/kafka.js'

const { KafkaJS } = createRequire('/opt/infra/package.json')(
  '@confluentinc/kafka-javascript',
)
const id = 'probe_' + randomUUID().replaceAll('-', '')
const database = id + '_db'
const secret = randomBytes(32).toString('hex')
const root = {
  host: 'postgres',
  user: 'postgres',
  password: readFileSync('/run/secrets/postgres', 'utf8'),
}
const fail = (error) => assert.fail(error)
const admin = pool({ ...root, database: 'postgres' }, fail)
const owner = pool({ ...root, database }, fail)
const db = pool(
  { host: 'postgres', database, user: id, password: secret },
  fail,
)
let createdRole = false,
  createdDb = false
before(async () => {
  await admin.query(`CREATE ROLE ${id} LOGIN PASSWORD '${secret}'`)
  createdRole = true
  await admin.query(`CREATE DATABASE ${database}`)
  createdDb = true
  await owner.query(
    `REVOKE ALL ON DATABASE ${database} FROM PUBLIC; GRANT CONNECT ON DATABASE ${database} TO ${id}`,
  )
  for (const file of ['0001_baseline.sql', '0002_messaging.sql'])
    await owner.query(readFileSync('/migrations/' + file, 'utf8'))
  await owner.query(`GRANT USAGE ON SCHEMA app TO ${id};
 CREATE TABLE app.effects(id uuid PRIMARY KEY);
 GRANT INSERT,SELECT ON app.effects TO ${id}`)
})
after(async () => {
  await Promise.all([db.end(), owner.end()])
  try {
    if (createdDb) await admin.query('DROP DATABASE ' + database)
    if (createdRole) await admin.query('DROP ROLE ' + id)
  } finally {
    await admin.end()
  }
})
const record = (key, sequence = 1) => ({
  topic: id,
  key,
  event: {
    eventId: randomUUID(),
    schemaVersion: 1,
    type: 'Probe',
    aggregateId: key,
    aggregateType: 'test',
    sequence,
    producer: 'test',
    correlationId: randomUUID(),
    causationId: null,
    traceparent: null,
    occurredAt: new Date().toISOString(),
    data: { ok: true },
  },
})
const save = (rec) => transaction(db, (client) => enqueue(client, rec))
const effect = (client, event) =>
  client.query('INSERT INTO app.effects VALUES($1)', [event.eventId])
const count = async (table) =>
  (await db.query('SELECT count(*)::int AS n FROM app.' + table)).rows[0].n

test('rollback removes business effect, durable event and inbox marker', async () => {
  const rec = record('rollback')
  await assert.rejects(
    transaction(db, async (client) => {
      await enqueue(client, rec)
      await effect(client, rec.event)
      throw new Error('abort')
    }),
    /abort/,
  )
  await assert.rejects(
    consumeOnce(db, 'one', rec.event, async (client, event) => {
      await effect(client, event)
      throw new Error('abort')
    }),
    /abort/,
  )
  for (const table of ['outbox', 'effects', 'inbox'])
    assert.equal(await count(table), 0)
})
test('duplicate consumers race, conflicting content is rejected', async () => {
  const { event } = record('duplicate')
  const results = await Promise.all(
    Array.from({ length: 12 }, () => consumeOnce(db, 'one', event, effect)),
  )
  assert.equal(results.filter(Boolean).length, 1)
  assert.equal(await count('effects'), 1)
  await assert.rejects(
    consumeOnce(db, 'one', { ...event, data: { changed: true } }, effect),
    /identity conflict/,
  )
  await assert.rejects(db.query('DELETE FROM app.inbox'), { code: '42501' })
})
test('only the current lease holder can release a worker', async () => {
  const leases = await Promise.all(
    Array.from({ length: 6 }, () => acquire(db, 'worker')),
  )
  assert.equal(leases.filter(Boolean).length, 1)
  const first = leases.find(Boolean)
  await owner.query(
    "UPDATE app.worker_leases SET expires_at=now()-interval '1 second'",
  )
  const next = await acquire(db, 'worker')
  assert.ok(next)
  assert.equal(await first.release(), false)
  assert.equal(await next.release(), true)
})
test('relay serializes each stream while unrelated work progresses', async () => {
  await save(record('ordered'))
  await save(record('ordered', 2))
  await assert.rejects(save(record('ordered', 1)), /Out-of-order/)
  const observed = []
  await relayOne(db, async (r) => {
    observed.push(r.event.sequence)
    await save(record('separate'))
    assert.equal(
      await relayOne(db, async (other) => assert.equal(other.key, 'separate')),
      true,
    )
    assert.equal(await relayOne(db, fail), false)
  })
  await relayOne(db, async (r) => observed.push(r.event.sequence))
  assert.deepEqual(observed, [1, 2])
})
test('batched relay retries the same heads and preserves stream order', async () => {
  for (const key of ['batch-A', 'batch-B']) {
    await save(record(key, 1))
    await save(record(key, 2))
  }
  const batch = []
  await assert.rejects(
    relayBatch(db, async (records) => {
      assert.equal(records.length, 2)
      assert.ok(records.every((r) => r.event.sequence === 1))
      batch.push(...records.map((r) => r.event.eventId))
      assert.equal(await relayBatch(db, fail), false)
      throw Error('lost acknowledgment')
    }),
    /lost acknowledgment/,
  )
  assert.equal(await relayBatch(db, fail), false)
  await owner.query(
    'UPDATE app.outbox SET available_at=now() WHERE published_at IS NULL',
  )
  await relayBatch(db, async (records) => {
    assert.deepEqual(records.map((r) => r.event.eventId).sort(), batch.sort())
  })
  await relayBatch(db, async (records) => {
    assert.equal(records.length, 2)
    assert.ok(records.every((r) => r.event.sequence === 2))
  })
  assert.equal(await relayBatch(db, fail), false)
})
test('failed publish waits for retry, expired token cannot finalize redelivery', async () => {
  const rec = record('retry')
  await save(rec)
  await assert.rejects(
    relayOne(db, async () => {
      throw new Error('offline')
    }),
    /offline/,
  )
  assert.equal(await relayOne(db, fail), false)
  await owner.query(
    'UPDATE app.outbox SET available_at=now() WHERE published_at IS NULL',
  )
  await assert.rejects(
    relayOne(db, async () => {
      await owner.query(
        'UPDATE app.outbox SET lease_until=now() WHERE published_at IS NULL',
      )
      assert.equal(
        await relayOne(db, async (r) =>
          assert.equal(r.event.eventId, rec.event.eventId),
        ),
        true,
      )
    }),
    /lease lost/,
  )
  assert.equal(await relayOne(db, fail), false)
})
test('native producer reconnects and manual offset commit follows durable handling', async () => {
  const kafka = new KafkaJS.Kafka({ kafkaJS: { brokers: ['redpanda:9092'] } })
  const manager = kafka.admin()
  await manager.connect()
  try {
    await manager.createTopics({
      topics: [{ topic: id, numPartitions: 1, replicationFactor: 1 }],
    })
    const rec = record('broker')
    await save(rec)
    const disconnected = kafka.producer()
    await disconnected.connect()
    await disconnected.disconnect()
    await assert.rejects(relayOne(db, publisher(disconnected)))
    await owner.query(
      'UPDATE app.outbox SET available_at=now() WHERE published_at IS NULL',
    )
    const producer = kafka.producer({ kafkaJS: { acks: -1 } })
    await producer.connect()
    try {
      assert.equal(await relayOne(db, publisher(producer)), true)
      await publisher(producer)(rec)
    } finally {
      await producer.disconnect()
    }
    const consumer = kafka.consumer({
      kafkaJS: { groupId: id, fromBeginning: true, autoCommit: false },
    })
    await consumer.connect()
    try {
      await consumer.subscribe({ topics: [id] })
      const done = Promise.withResolvers()
      const abort = new AbortController()
      const handled = []
      const handle = subscriber(
        consumer,
        async (event) => {
          assert.deepEqual(event, rec.event)
          handled.push(await consumeOnce(db, 'broker', event, effect))
        },
        done.reject,
      )
      try {
        await consumer.run({
          eachMessage: async (delivery) => {
            await handle(delivery)
            if (handled.length === 2) done.resolve()
          },
        })
        await Promise.race([
          done.promise,
          sleep(30000, null, { signal: abort.signal }).then(() =>
            assert.fail('No broker delivery'),
          ),
        ])
        assert.deepEqual(handled, [true, false])
      } finally {
        abort.abort()
      }
    } finally {
      await consumer.disconnect()
    }
    const grouped = kafka.consumer({
      kafkaJS: {
        groupId: id + '-grouped',
        fromBeginning: true,
        autoCommit: false,
      },
    })
    await grouped.connect()
    const done = Promise.withResolvers()
    const abort = new AbortController()
    try {
      await grouped.subscribe({ topics: [id] })
      let processed = 0
      const batches = durableBatches(
        grouped,
        async ({ message }) => {
          const event = JSON.parse(message.value.toString())
          assert.equal(await consumeOnce(db, 'broker', event, effect), false)
          processed++
        },
        done.reject,
      )
      await grouped.run({
        eachBatchAutoResolve: false,
        eachBatch: async (payload) => {
          await batches.eachBatch(payload)
          if (processed === 2) done.resolve()
        },
      })
      await Promise.race([
        done.promise,
        sleep(30000, null, { signal: abort.signal }).then(() =>
          assert.fail('No batch'),
        ),
      ])
      const positions = () =>
        grouped.committed([{ topic: id, partition: 0 }], 10000)
      assert.notEqual(Number((await positions())[0]?.offset), 2)
      await batches.flush()
      assert.equal(Number((await positions())[0].offset), 2)
    } finally {
      abort.abort()
      await grouped.disconnect()
    }
  } finally {
    try {
      await manager.deleteTopics({ topics: [id] })
    } finally {
      await manager.disconnect()
    }
  }
})
