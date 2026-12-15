import { randomUUID, createHash } from 'node:crypto'
import { outboxValues } from '@reconplus/messaging/delivery.js'
import { webhookTopic } from '@reconplus/contracts/webhooks.js'

/** @param {import('pg').Pool} db
 * @param {{payload:import('@reconplus/contracts/webhooks.js').Webhook,body:Buffer,keyId:string,timestamp:string,correlationId:string}} input */
export async function archive(
  db,
  { payload, body, keyId, timestamp, correlationId },
) {
  const hash = createHash('sha256').update(body).digest('hex')
  const receiptId = randomUUID()
  const [, stream, , topic, partition, event] = outboxValues({
    topic: webhookTopic,
    key: payload.gateway + ':' + payload.requestRef,
    event: {
      eventId: receiptId,
      type: 'WebhookVerified',
      schemaVersion: 1,
      producer: 'webhook-intake',
      aggregateType: 'receipt',
      aggregateId: receiptId,
      sequence: 1,
      occurredAt: new Date().toISOString(),
      correlationId,
      causationId: payload.eventId,
      traceparent: null,
      data: { ...payload, receiptId },
    },
  })
  const {
    rows: [receipt],
  } = await db.query({
    name: 'archive-webhook',
    text: 'SELECT * FROM app.archive_webhook($1,$2,$3,$4,$5,$6,$7,$8)',
    values: [event, stream, topic, partition, body, hash, keyId, timestamp],
  })
  return { receiptId: receipt.receipt_id, conflict: receipt.conflict }
}
