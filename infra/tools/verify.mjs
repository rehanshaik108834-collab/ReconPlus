import assert from 'node:assert/strict'
import confluent from '@confluentinc/kafka-javascript'
import { connect, transaction } from './db.mjs'
import { owners } from './owners.mjs'

async function verifyDatabase(name) {
  const db = name + '_db'
  const owner = await connect(name + '_migrator', db)
  try {
    const { rows } = await owner.query(
      'SELECT filename,applied_at::text FROM metadata.migrations ORDER BY filename',
    )
    assert.equal(rows[0].filename, '0001_baseline.sql')
    await assert.rejects(
      transaction(owner, async () => {
        await owner.query('CREATE TABLE metadata.rollback_probe(id integer)')
        await owner.query('SELECT 1/0')
      }),
      { code: '22012' },
    )
    assert.equal(
      (
        await owner.query(
          "SELECT to_regclass('metadata.rollback_probe') AS probe",
        )
      ).rows[0].probe,
      null,
    )
    const client = await connect(name, db)
    try {
      assert.equal(
        (await client.query('SELECT current_schema() AS schema')).rows[0]
          .schema,
        'app',
      )
      await assert.rejects(
        client.query('CREATE TABLE app.denied(id integer)'),
        { code: '42501' },
      )
      await assert.rejects(client.query('SELECT * FROM metadata.migrations'), {
        code: '42501',
      })
    } finally {
      await client.end()
    }
    for (const other of owners.filter((other) => other !== name)) {
      for (const role of [name, name + '_migrator'])
        await assert.rejects(connect(role, other + '_db'), { code: '42501' })
    }
    return rows
  } finally {
    await owner.end()
  }
}

const [mode, topic] = process.argv.slice(2)
assert.match(topic, /^reconplus-probe-[0-9a-f-]+$/)
assert.ok(['write', 'read'].includes(mode))
await assert.rejects(connect('payments', 'payments_db', 'invalid'), {
  code: '28P01',
})
const evidence = []
for (const name of owners) evidence.push(await verifyDatabase(name))
console.log(
  'Verified all six databases, 60 cross-database denials, permissions, rollback and password rejection',
)
const value = JSON.stringify({ topic, evidence })
const kafka = new confluent.KafkaJS.Kafka({
  kafkaJS: { brokers: ['redpanda:9092'] },
})
if (mode === 'write') {
  const producer = kafka.producer()
  await producer.connect()
  try {
    await producer.send({ topic, messages: [{ key: topic, value }] })
    console.log('Published migration history before restart')
  } finally {
    await producer.disconnect()
  }
} else {
  const consumer = kafka.consumer({
    kafkaJS: { groupId: topic, fromBeginning: true },
  })
  await consumer.connect()
  try {
    await consumer.subscribe({ topics: [topic] })
    const received = Promise.withResolvers()
    const timeout = setTimeout(
      () => received.reject(new Error('Kafka read timed out')),
      30000,
    )
    try {
      await consumer.run({
        eachMessage: async ({ message }) => received.resolve(message),
      })
      const message = await received.promise
      assert.equal(message.key.toString(), topic)
      assert.equal(message.value.toString(), value)
      console.log(
        'Kafka record and all original migration timestamps survived restart',
      )
    } finally {
      clearTimeout(timeout)
    }
  } finally {
    await consumer.disconnect()
  }
}
