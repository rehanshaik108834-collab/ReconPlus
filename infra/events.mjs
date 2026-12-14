import { readFileSync, writeFileSync, rmSync } from 'node:fs'
import { createRequire } from 'node:module'
import { setTimeout as sleep } from 'node:timers/promises'
import { pool } from '@reconplus/messaging/database.js'
import { backoff, relayBatch } from '@reconplus/messaging/delivery.js'
import { durableBatches, batchPublisher } from '@reconplus/messaging/kafka.js'
import { logger } from '@reconplus/observability/index.js'
import { webhookTopic, paymentTopic } from '@reconplus/contracts/webhooks.js'
import {
  consumerName,
  checkConflict,
} from '../apps/payments/src/observations.js'
import { dlqTopic, handleDelivery } from '../apps/payments/src/failures.js'
import { ledgerTopic } from '@reconplus/contracts/payments.js'
import * as ledger from '../apps/ledger/src/post.js'
import * as clearing from '../apps/ledger/src/clearing.js'
import * as recon from '../apps/reconciliation/src/events.js'
import { register } from '../apps/ops-api/src/failures.js'
import { hintFor } from '../apps/ops-api/src/hints.js'
import {
  clearingTopic,
  progressTopic,
} from '@reconplus/contracts/settlement.js'

const { KafkaJS } = createRequire('/opt/infra/package.json')(
  '@confluentinc/kafka-javascript',
)
const owner = process.argv[2]
if (!['payments', 'intake', 'ledger', 'recon', 'ops'].includes(owner))
  throw new Error('Unknown event owner')
const secret = (name) => readFileSync('/run/secrets/' + name, 'utf8')
const log = logger(owner + '-events')
const db = pool(
  {
    host: 'postgres',
    user: owner,
    database: owner + '_db',
    password: secret(owner),
  },
  () => log.error('database unavailable'),
)
const kafka = new KafkaJS.Kafka({
  kafkaJS: { brokers: ['redpanda:9092'], clientId: owner + '-events' },
})
const ready = '/tmp/worker-ready'
const relaySize = 32
let stopping = false
process.once('SIGTERM', () => {
  stopping = true
})
process.once('SIGINT', () => {
  stopping = true
})

async function topics() {
  const admin = kafka.admin()
  await admin.connect()
  try {
    const existing = await admin.listTopics()
    const missing = [
      webhookTopic,
      paymentTopic,
      dlqTopic,
      ledgerTopic,
      clearingTopic,
      progressTopic,
    ].filter((name) => !existing.includes(name))
    if (missing.length)
      await admin.createTopics({
        topics: missing.map((topic) => ({
          topic,
          numPartitions: 3,
          replicationFactor: 1,
        })),
      })
  } finally {
    await admin.disconnect()
  }
}

async function persist(delivery) {
  if (owner === 'ops') {
    const hint =
      delivery.topic === dlqTopic
        ? await register(db, delivery)
        : hintFor(delivery.topic, delivery.message.value)
    if (hint)
      await db.query("SELECT pg_notify('ops_live',$1)", [JSON.stringify(hint)])
    else log.warn('ignored invalid operations event')
    return
  }
  const handler =
    owner === 'recon'
      ? recon.handleDelivery
      : owner === 'ledger'
        ? delivery.topic === clearingTopic
          ? clearing.handleDelivery
          : ledger.handleDelivery
        : handleDelivery
  const { outcome: verdict, eventId, paymentId } = await handler(db, delivery)
  if (['APPLIED', 'ALREADY_APPLIED', 'NO_CHANGE', 'REPLAY'].includes(verdict))
    return
  log.warn({ eventId, code: verdict }, 'delivery flagged for review')
  if (verdict === 'TERMINAL_CONFLICT') {
    const status = await checkConflict(
      secret('gateway_client'),
      paymentId,
    ).catch(() => 'LOOKUP_UNAVAILABLE')
    log.warn(
      { eventId, code: status },
      'provider lookup after terminal conflict',
    )
  }
}

async function run() {
  await topics()
  const producer = kafka.producer({
    kafkaJS: { acks: -1 },
    'linger.ms': 1,
    'message.timeout.ms': 10000,
  })
  const publish = batchPublisher(producer)
  let consumer,
    batches,
    failed = false
  try {
    await producer.connect()
    if (owner !== 'intake') {
      consumer = kafka.consumer({
        kafkaJS: {
          groupId:
            owner === 'ops'
              ? 'ops.dlq.v1'
              : owner === 'recon'
                ? recon.consumerName
                : owner === 'ledger'
                  ? ledger.consumerName
                  : consumerName,
          autoCommit: false,
          fromBeginning: true,
        },
      })
      await consumer.connect()
      await consumer.subscribe({
        topics:
          owner === 'ops'
            ? [dlqTopic, paymentTopic, ledgerTopic, progressTopic]
            : owner === 'recon'
              ? [paymentTopic, ledgerTopic]
              : owner === 'ledger'
                ? [paymentTopic, clearingTopic]
                : [webhookTopic],
      })
      const onFailure = () => {
        failed = true
      }
      batches = durableBatches(consumer, persist, onFailure)
      await consumer.run({
        partitionsConsumedConcurrently: owner === 'recon' ? 6 : 3,
        eachBatchAutoResolve: false,
        eachBatch: batches.eachBatch,
      })
    }
    writeFileSync(ready, 'ready')
    const connectedAt = Date.now()
    let heartbeat = 0
    let nextCommit = 0
    while (!stopping && !failed) {
      if (batches && performance.now() >= nextCommit) {
        await batches.flush()
        nextCommit = performance.now() + 200
      }
      if (Date.now() - connectedAt > 30000) interruptions = 0
      try {
        if (owner === 'ops' && Date.now() >= heartbeat) {
          await db.query("SELECT pg_notify('ops_live','pulse')")
          heartbeat = Date.now() + 3000
        }
        // Coalesce sparse writes, but drain a full batch without a polling delay.
        let sent = 0
        await relayBatch(
          db,
          async (records) => {
            await publish(records)
            sent = records.length
          },
          { size: relaySize },
        )
        if (sent < relaySize) await sleep(sent ? 50 : 100)
      } catch {
        log.warn('publication deferred')
        await sleep(1000)
      }
    }
    if (failed) throw new Error('Uncommitted delivery')
    await batches?.flush()
  } finally {
    rmSync(ready, { force: true })
    await Promise.allSettled([producer.disconnect(), consumer?.disconnect()])
  }
}

rmSync(ready, { force: true })
let interruptions = 0
while (!stopping) {
  try {
    await run()
  } catch {
    log.error('event connection interrupted, reconnecting')
    await sleep(backoff(++interruptions))
  }
}
await db.end()
