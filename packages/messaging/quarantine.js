import { randomUUID } from 'node:crypto'
import { setTimeout as sleep } from 'node:timers/promises'
import { transaction } from './database.js'
import { backoff, enqueue, IdentityConflict } from './delivery.js'
import { replayRoutes } from './replay.js'

export const dlqTopic = 'reconplus.dlq.v1'
export class BusinessConflict extends Error {}
/** @typedef {import('pg').PoolClient} Client */
/** @typedef {import('./kafka.js').Delivery} Delivery */
/** @template T @typedef {{paymentId:string|null,eventId:string|null,code:string,event:T|null}} Inspected */

/** @param {unknown} error */
export function failureKind(error) {
  if (error instanceof BusinessConflict) return 'BUSINESS_CONFLICT'
  if (error instanceof IdentityConflict) return 'IDENTITY_CONFLICT'
  const code =
    error instanceof Error && 'code' in error ? String(error.code) : ''
  if (['55P03', '40P01', '40001'].includes(code)) return 'TRANSIENT'
  if (['22021', '22P05', '22P02', '23514', '23505'].includes(code))
    return 'REJECTED_DATA'
  // Connectivity failures and unknown service faults must leave the offset uncommitted.
  throw error
}

/** @template {{correlationId:string}} T
 * @param {{owner:string,consumerName:string,inspect:(message:Delivery['message'])=>Inspected<T>,apply:(client:Client,event:T)=>Promise<string>,holdLive?:(client:Client,event:T)=>Promise<boolean>,progressOutcome?:(event:T)=>string|null}} options */
export function recoverableConsumer({
  owner,
  consumerName,
  inspect,
  apply,
  holdLive,
  progressOutcome,
}) {
  /** Both live delivery and replay use this boundary. Later observations for the
   * same attempt wait until all earlier quarantines have been resolved.
   * @param {Client} client @param {Inspected<T>} input @param {boolean} blocked */
  async function attempt(client, input, blocked) {
    if (!input.event) return { error: input.code }
    if (blocked) return { error: 'DEPENDENCY_BLOCKED' }
    await client.query('SAVEPOINT callback')
    try {
      const outcome = await apply(client, input.event)
      await client.query('RELEASE SAVEPOINT callback')
      return { outcome }
    } catch (error) {
      const code = failureKind(error)
      await client.query('ROLLBACK TO SAVEPOINT callback')
      return { error: code }
    }
  }

  /** @param {Client} client @param {string} id */
  async function resolveFailure(client, id) {
    await client.query(
      "UPDATE app.failed_deliveries SET status='RESOLVED',resolved_at=clock_timestamp(),next_at=NULL WHERE id=$1",
      [id],
    )
  }

  /** @param {Client} client @param {Delivery} delivery @param {Inspected<T>} input */
  async function processDelivery(client, delivery, input) {
    const { topic, partition, message } = delivery
    const coordinates = [consumerName, topic, partition, message.offset]
    const {
      rows: [guard],
    } = await client.query({
      name: 'lock-delivery',
      text: 'SELECT * FROM app.lock_delivery($1,$2,$3,$4,$5,$6)',
      values: [JSON.stringify(coordinates), ...coordinates, input.paymentId],
    })
    const previous = guard.id ? guard : null
    if (previous && previous.status !== 'RETRY')
      return { outcome: previous.status }
    if (Number(previous?.wait_ms) > 0) return { wait: Number(previous.wait_ms) }
    // Hold only the first delivery. Explicit replay always validates the original bytes.
    const result =
      !previous && input.event && (await holdLive?.(client, input.event))
        ? { error: 'SIMULATED_HOLD' }
        : await attempt(client, input, guard.blocked)
    if (!result.error) {
      if (previous) await resolveFailure(client, previous.id)
      return { outcome: result.outcome }
    }
    const code = result.error
    const id = previous?.id ?? randomUUID()
    const history = [
      ...(previous?.history ?? []),
      { code, at: new Date().toISOString() },
    ]
    const wait =
      code === 'TRANSIENT' && history.length <= 3
        ? backoff(history.length)
        : null
    await client.query(
      `INSERT INTO app.failed_deliveries
      (consumer,topic,partition_no,source_offset,id,source_event_id,payment_id,message_key,raw_value,code,status,history,next_at)
     VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,clock_timestamp()+$13 * interval '1 millisecond')
     ON CONFLICT(consumer,topic,partition_no,source_offset) DO UPDATE
     SET status=excluded.status,history=excluded.history,code=excluded.code,next_at=excluded.next_at`,
      [
        ...coordinates,
        id,
        input.eventId,
        input.paymentId,
        message.key,
        message.value,
        code,
        wait ? 'RETRY' : 'QUARANTINED',
        JSON.stringify(history),
        wait,
      ],
    )
    if (wait) return { wait }
    await enqueue(client, {
      topic: dlqTopic,
      key: consumerName + ':' + (input.eventId ?? id),
      event: {
        eventId: id,
        producer: owner,
        schemaVersion: 1,
        type: 'DeliveryQuarantined',
        aggregateType: 'failed-delivery',
        aggregateId: id,
        sequence: 1,
        occurredAt: new Date().toISOString(),
        causationId: input.eventId,
        correlationId: input.event?.correlationId ?? id,
        traceparent: null,
        data: {
          failureId: id,
          consumer: consumerName,
          topic,
          partition,
          offset: message.offset,
          code,
          history,
          payloadRef: owner + '/' + id,
        },
      },
    })
    return { outcome: 'QUARANTINED' }
  }

  /** @param {import('pg').Pool} db @param {Delivery} delivery */
  async function handleDelivery(db, delivery) {
    const input = inspect(delivery.message)
    const outcome = input.event && !holdLive && progressOutcome?.(input.event)
    if (outcome && input.paymentId) {
      const { topic, partition, message } = delivery
      const coordinates = [consumerName, topic, partition, message.offset]
      try {
        const {
          rows: [row],
        } = await db.query({
          name: 'record-progress',
          text: 'SELECT app.record_progress($1,$2,$3,$4,$5,$6) AS inserted',
          values: [JSON.stringify(coordinates), ...coordinates, input.event],
        })
        if (row.inserted)
          return { outcome, eventId: input.eventId, paymentId: input.paymentId }
      } catch (error) {
        // Only data errors should be retried under the quarantine savepoint.
        if (failureKind(error) !== 'REJECTED_DATA') throw error
      }
    }
    for (;;) {
      const result = await transaction(db, (client) =>
        processDelivery(client, delivery, input),
      )
      if (!result.wait)
        return {
          outcome: result.outcome,
          eventId: input.eventId,
          paymentId: input.paymentId,
        }
      await sleep(result.wait)
    }
  }
  const recoveryRouter = replayRoutes(
    consumerName,
    owner + '-recovery',
    async (client, message, ordinal) => {
      const input = inspect(message)
      const blocked = await client.query(
        `SELECT FROM app.failed_deliveries WHERE payment_id=$1 AND status<>'RESOLVED'
         AND ordinal<$2 LIMIT 1`,
        [input.paymentId, ordinal],
      )
      const result = await attempt(client, input, Boolean(blocked.rowCount))
      if (!result.error) await resolveFailure(client, message.failureId)
      return (
        result.error ??
        (result.outcome === 'REPLAY' ? 'ALREADY_PROCESSED' : result.outcome)
      )
    },
  )
  return { handleDelivery, recoveryRouter }
}
