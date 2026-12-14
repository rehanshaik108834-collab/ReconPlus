import { randomUUID } from 'node:crypto'
import { envelope } from '@reconplus/contracts/index.js'
import { transaction } from './database.js'

/** @typedef {import('pg').PoolClient} Client */
/** @typedef {import('pg').Pool} Pool */
/** @typedef {import('@reconplus/contracts/index.js').Event} Event */
/** @typedef {{topic:string,key:string,event:Event}} RecordToSend */

/** @param {RecordToSend} record */
export function outboxValues({ topic, key, event }) {
  envelope.parse(event)
  const stream = JSON.stringify([
    event.producer,
    event.aggregateType,
    event.aggregateId,
  ])
  return /** @type {const} */ ([
    event.eventId,
    stream,
    event.sequence,
    topic,
    key,
    event,
  ])
}

/** Use within the transaction that writes the aggregate.
 * @param {Client} client @param {RecordToSend} record */
export async function enqueue(client, record) {
  const values = outboxValues(record)
  await client.query('SELECT pg_advisory_xact_lock(hashtextextended($1,0))', [
    values[1],
  ])
  const result = await client.query(
    `INSERT INTO app.outbox(event_id,stream,sequence,topic,partition_key,payload)
 SELECT $1,$2,$3,$4,$5,$6 WHERE NOT EXISTS
 (SELECT FROM app.outbox WHERE stream=$2 AND sequence >= $3)`,
    [...values],
  )
  if (!result.rowCount) throw new Error('Out-of-order publication')
}

/** @param {Pool} db @param {string} consumer @param {Event} event
 * @param {(client:Client,event:Event)=>Promise<void>} work */
export async function consumeOnce(db, consumer, event, work) {
  return transaction(db, (client) => consumeIn(client, consumer, event, work))
}

export class IdentityConflict extends Error {}

/** Use inside the owner's transaction so failure resolution and the inbox commit together.
 * @param {Client} client @param {string} consumer @param {Event} event
 * @param {(client:Client,event:Event)=>Promise<void>} work */
export async function consumeIn(client, consumer, event, work) {
  envelope.parse(event)
  const args = [consumer, event.eventId, event]
  const inserted = await client.query(
    'INSERT INTO app.inbox(consumer,event_id,payload) VALUES($1,$2,$3) ON CONFLICT DO NOTHING',
    args,
  )
  if (!inserted.rowCount) {
    const duplicate = await client.query(
      'SELECT FROM app.inbox WHERE consumer=$1 AND event_id=$2 AND payload=$3::jsonb',
      args,
    )
    if (!duplicate.rowCount)
      throw new IdentityConflict('Event identity conflict')
    return false
  }
  await work(client, event)
  return true
}

/** @param {number} attempt */
export function backoff(attempt, random = Math.random) {
  if (!Number.isSafeInteger(attempt) || attempt < 1)
    throw new RangeError('Invalid attempt')
  return Math.round(
    1000 * 4 ** Math.min(2, attempt - 1) * (0.8 + 0.4 * random()),
  )
}

/** @param {number} ms */
function duration(ms) {
  if (!Number.isSafeInteger(ms) || ms < 1 || ms > 86400000)
    throw new RangeError('Invalid lease duration')
  return ms
}

/** @param {Pool} db @param {string} resource */
export async function acquire(db, resource, ttl = 30000) {
  const token = randomUUID()
  const result = await db.query(
    `INSERT INTO app.worker_leases VALUES ($1,$2,clock_timestamp()+$3 * interval '1 millisecond')
 ON CONFLICT(resource) DO UPDATE SET token=excluded.token, expires_at=excluded.expires_at
 WHERE worker_leases.expires_at <= clock_timestamp()`,
    [resource, token, duration(ttl)],
  )
  if (!result.rowCount) return null
  return {
    token,
    async release() {
      const released = await db.query(
        'UPDATE app.worker_leases SET expires_at=clock_timestamp() WHERE resource=$1 AND token=$2 AND expires_at>clock_timestamp()',
        [resource, token],
      )
      return released.rowCount === 1
    },
  }
}

/** @param {Pool} db @param {(record:RecordToSend)=>Promise<void>} publish */
export function relayOne(
  db,
  publish,
  { ttl = 30000, random = Math.random } = {},
) {
  return relayBatch(db, (records) => publish(records[0]), {
    ttl,
    random,
    size: 1,
  })
}

/** Claim at most one head per stream. A failed batch can be redelivered,
 * so consumers still fence each event through their inbox.
 * @param {Pool} db @param {(records:RecordToSend[])=>Promise<void>} publish */
export async function relayBatch(
  db,
  publish,
  { ttl = 30000, random = Math.random, size = 32 } = {},
) {
  if (!Number.isInteger(size) || size < 1 || size > 128)
    throw new RangeError('Invalid relay batch size')
  const token = randomUUID()
  const { rows } = await db.query(
    `WITH candidate AS (
 SELECT o.event_id FROM app.outbox o WHERE published_at IS NULL
 AND available_at <= now() AND (lease_until IS NULL OR lease_until<=now())
 AND NOT EXISTS (SELECT FROM app.outbox older WHERE older.stream=o.stream
 AND older.published_at IS NULL AND older.sequence<o.sequence)
 ORDER BY available_at,created_at,event_id LIMIT $3 FOR UPDATE SKIP LOCKED)
 UPDATE app.outbox o SET lease_token=$1,lease_until=clock_timestamp()+$2 * interval '1 millisecond',attempts=attempts+1
 FROM candidate WHERE o.event_id=candidate.event_id RETURNING o.*`,
    [token, duration(ttl), size],
  )
  if (!rows.length) return false
  const ids = rows.map((r) => r.event_id)
  const guard =
    'WHERE event_id=ANY($1::uuid[]) AND lease_token=$2 AND lease_until>clock_timestamp()'
  try {
    await publish(
      rows.map((row) => ({
        topic: row.topic,
        key: row.partition_key,
        event: envelope.parse(row.payload),
      })),
    )
  } catch (error) {
    await db.query(
      `UPDATE app.outbox SET lease_token=NULL,lease_until=NULL,available_at=clock_timestamp()+$3 * interval '1 millisecond' ${guard}`,
      [ids, token, backoff(Math.max(...rows.map((r) => r.attempts)), random)],
    )
    throw error
  }
  const marked = await db.query(
    `UPDATE app.outbox SET lease_token=NULL,lease_until=NULL,published_at=clock_timestamp() ${guard}`,
    [ids, token],
  )
  if (marked.rowCount !== rows.length) throw new Error('Outbox lease lost')
  return true
}
