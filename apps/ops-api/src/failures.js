import { z } from 'zod'
import { envelope } from '@reconplus/contracts/index.js'
import { paymentTopic, webhookTopic } from '@reconplus/contracts/webhooks.js'
import { ledgerTopic } from '@reconplus/contracts/payments.js'
import { clearingTopic } from '@reconplus/contracts/settlement.js'
import { ApiError } from '@reconplus/observability/index.js'

const owners = {
  'payments.webhooks.v1': {
    service: 'payments',
    token: 'recovery_token',
    topics: [webhookTopic],
  },
  'ledger.payments.v1': {
    service: 'ledger',
    token: 'ledger_recovery',
    topics: [paymentTopic],
  },
  'ledger.clearing.v1': {
    service: 'ledger',
    token: 'ledger_recovery',
    topics: [clearingTopic],
  },
  'recon.facts.v1': {
    service: 'recon',
    token: 'recon_recovery',
    topics: [paymentTopic, ledgerTopic],
  },
}
const consumer = z.enum(ownersKeys())
function ownersKeys() {
  return /** @type {(keyof owners)[]} */ (Object.keys(owners))
}
const notice = envelope.extend({
  type: z.literal('DeliveryQuarantined'),
  aggregateType: z.literal('failed-delivery'),
  sequence: z.literal(1),
  data: z.object({
    consumer,
    failureId: z.uuid(),
    topic: z.string(),
    partition: z.int().nonnegative().max(2147483647),
    offset: z
      .string()
      .regex(/^\d{1,19}$/)
      .refine((s) => BigInt(s) <= 9223372036854775807n),
    code: z.string().regex(/^[A-Z0-9_]{1,100}$/),
    payloadRef: z.string(),
  }),
})
/** @typedef {import('pg').Pool} Pool */
/** @param {Pool} db @param {import('@reconplus/messaging/kafka.js').Delivery} delivery */
export async function register(db, delivery) {
  let input
  try {
    input = notice.parse(JSON.parse(delivery.message.value?.toString() ?? ''))
  } catch {
    return false
  }
  const d = input.data,
    owner = owners[d.consumer]
  if (
    input.producer !== owner.service ||
    input.eventId !== d.failureId ||
    input.aggregateId !== d.failureId ||
    d.payloadRef !== owner.service + '/' + d.failureId ||
    !owner.topics.includes(d.topic)
  )
    return false
  await db.query(
    `INSERT INTO app.failed_deliveries(id,consumer,topic,partition_no,source_offset,code,payload_ref,created_at,source_event_id)
 VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9) ON CONFLICT DO NOTHING`,
    [
      d.failureId,
      d.consumer,
      d.topic,
      d.partition,
      d.offset,
      d.code,
      d.payloadRef,
      input.occurredAt,
      input.causationId,
    ],
  )
  return {
    kind: 'failure',
    id: d.failureId,
    version: 1,
    time: input.occurredAt,
  }
}
/** @param {Pool} db @param {string} id */
export async function target(db, id) {
  const {
    rows: [row],
  } = await db.query('SELECT consumer FROM app.failed_deliveries WHERE id=$1', [
    id,
  ])
  if (!row) throw new ApiError('NOT_FOUND')
  const group = consumer.parse(row.consumer)
  return {
    ...owners[group],
    group,
    path:
      '/internal/v1/' +
      (group === 'ledger.clearing.v1' ? 'clearing-failures' : 'failures') +
      '/' +
      id,
  }
}
const limit = z
  .string()
  .regex(/^(?:[1-9]\d?|100)$/)
  .default('25')
  .transform(Number)
const filters = z.strictObject({
  group: consumer.optional(),
  status: z.enum(['QUARANTINED', 'RESOLVED']).optional(),
  cursor: z.uuid().optional(),
  limit,
  from: z.iso.datetime().optional(),
  to: z.iso.datetime().optional(),
})
/** @param {Pool} db @param {unknown} query */
export async function failures(db, query) {
  const parsed = filters.safeParse(query)
  if (!parsed.success) throw new ApiError('INVALID')
  const q = parsed.data
  if (q.from && q.to && Date.parse(q.from) >= Date.parse(q.to))
    throw new ApiError('INVALID')
  const { rows } = await db.query(
    `SELECT id,source_event_id AS "eventId",consumer,topic,partition_no AS partition,source_offset AS "offset",code,status,created_at AS "createdAt"
 FROM app.failed_deliveries WHERE ($1::text IS NULL OR consumer=$1) AND ($2::text IS NULL OR status=$2)
 AND ($3::uuid IS NULL OR (created_at,id)<(SELECT created_at,id FROM app.failed_deliveries WHERE id=$3))
 AND ($4::timestamptz IS NULL OR created_at>=$4) AND ($5::timestamptz IS NULL OR created_at<$5)
 ORDER BY created_at DESC,id DESC LIMIT $6`,
    [q.group, q.status, q.cursor, q.from, q.to, q.limit + 1],
  )
  return {
    items: rows.slice(0, q.limit),
    nextCursor: rows.length > q.limit ? rows[q.limit - 1].id : null,
  }
}
/** @param {Pool} db @param {unknown} query */
export async function history(db, query) {
  const parsed = z
    .strictObject({
      cursor: z
        .string()
        .regex(/^[1-9]\d{0,17}$/)
        .optional(),
      limit,
      actor: z.uuid().optional(),
      correlationId: z.uuid().optional(),
    })
    .safeParse(query)
  if (!parsed.success) throw new ApiError('INVALID')
  const q = parsed.data
  const { rows } = await db.query(
    `SELECT id,actor,action,target,reason,request_id AS "requestId",correlation_id AS "correlationId",result,at
 FROM app.audit_events WHERE ($1::bigint IS NULL OR id<$1) AND ($2::uuid IS NULL OR actor=$2)
 AND ($3::uuid IS NULL OR correlation_id=$3) ORDER BY id DESC LIMIT $4`,
    [q.cursor, q.actor, q.correlationId, q.limit + 1],
  )
  return {
    items: rows.slice(0, q.limit),
    nextCursor: rows.length > q.limit ? rows[q.limit - 1].id : null,
  }
}
