import { randomUUID } from 'node:crypto'
import { setTimeout as wait } from 'node:timers/promises'
import { sign } from '@reconplus/contracts/signatures.js'
import { backoff } from '@reconplus/messaging/delivery.js'
import { adapters } from './providers.js'
import { webhook } from './contracts.js'

/** @typedef {{db:import('pg').Pool,keys:ReadonlyMap<string,Buffer>,log:import('pino').Logger}} Worker */

const claim = `WITH candidate AS (
 SELECT d.event_id,d.copy FROM app.deliveries d
 JOIN app.provider_operations o ON o.request_ref=d.request_ref
 LEFT JOIN app.scenarios s ON o.scenario_id=s.id
 WHERE d.state='QUEUED' AND (d.lease_until IS NULL OR d.lease_until<=now())
 AND (d.retry_at IS NULL OR d.retry_at<=now())
 AND d.due_at<=now()+coalesce(s.offset_ms,0)*interval '1 millisecond'
 AND (d.kind NOT IN ('PENDING','REFUND_PENDING') OR EXISTS (
 SELECT FROM app.deliveries prior WHERE prior.request_ref=d.request_ref AND prior.kind NOT IN ('PENDING','REFUND_PENDING')
 AND prior.state IN ('SENT','EXHAUSTED')))
 ORDER BY d.due_at,d.copy LIMIT 1 FOR UPDATE OF d SKIP LOCKED
)
UPDATE app.deliveries d SET attempts=d.attempts+1,lease_token=$1,lease_until=now()+interval '30 seconds'
FROM candidate c, app.provider_operations o
WHERE d.event_id=c.event_id AND d.copy=c.copy AND o.request_ref=d.request_ref
RETURNING d.*, o.provider_id,o.charge_provider_id,o.gateway,o.amount_paise,o.currency,o.observed_at`

/** @param {Worker} worker */
export async function deliverOne({ db, keys, log }) {
  const token = randomUUID()
  const {
    rows: [row],
  } = await db.query(claim, [token])
  if (!row) return false
  const event = webhook.parse({
    eventId: row.event_id,
    ...(row.charge_provider_id
      ? { chargeProviderId: row.charge_provider_id }
      : {}),
    requestRef: row.request_ref,
    providerId: row.provider_id,
    gateway: row.gateway,
    amountPaise: row.amount_paise,
    currency: row.currency,
    kind: row.kind,
    occurredAt: new Date(
      row.observed_at.getTime() - (row.kind.endsWith('PENDING') ? 1 : 0),
    ).toISOString(),
  })
  const keyId = adapters[event.gateway].keyId
  const secret = keys.get(keyId)
  if (!secret) throw new Error('Missing signing key')
  const body = Buffer.from(JSON.stringify(event))
  const timestamp = Math.floor(Date.now() / 1000)
  let status = null
  const started = performance.now()
  try {
    const response = await fetch(
      'http://webhook-intake:4002/api/v1/webhooks/' + event.gateway,
      {
        method: 'POST',
        body,
        redirect: 'manual',
        signal: AbortSignal.timeout(5000),
        headers: {
          'content-type': 'application/json',
          'x-key-id': keyId,
          'x-timestamp': String(timestamp),
          'x-signature': sign(body, timestamp, secret),
        },
      },
    )
    status = response.status
    await response.body?.cancel()
  } catch {
    log.warn(
      { eventId: event.eventId, attempt: row.attempts },
      'callback transport failed',
    )
  }
  const sent = status !== null && status >= 200 && status < 300
  log.info(
    {
      component: 'callback',
      eventId: event.eventId,
      status: status ?? 0,
      durationMs: performance.now() - started,
    },
    'callback completed',
  )
  const state = sent ? 'SENT' : row.attempts >= 4 ? 'EXHAUSTED' : 'QUEUED'
  const result = await db.query(
    `UPDATE app.deliveries SET state=$1,http_status=$2,
 retry_at=CASE WHEN $1='QUEUED' THEN now()+$3*interval '1 millisecond' END,
 lease_token=NULL,lease_until=NULL WHERE event_id=$4 AND copy=$5 AND lease_token=$6 AND lease_until>now()`,
    [state, status, backoff(row.attempts), event.eventId, row.copy, token],
  )
  if (!result.rowCount)
    log.warn({ eventId: event.eventId }, 'delivery lease expired')
  if (state === 'EXHAUSTED')
    log.error({ eventId: event.eventId, status }, 'callback retries exhausted')
  return true
}

/** @param {Worker} worker @param {()=>boolean} accepting */
export async function dispatch(worker, accepting) {
  while (accepting()) {
    try {
      if (!(await deliverOne(worker))) await wait(250)
    } catch {
      worker.log.error({ component: 'dispatch' }, 'could not process callback')
      await wait(1000)
    }
  }
}
