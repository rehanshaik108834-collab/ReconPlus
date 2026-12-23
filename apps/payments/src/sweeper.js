import { randomUUID } from 'node:crypto'
import { setTimeout as sleep } from 'node:timers/promises'
import { charge } from '@reconplus/contracts/provider.js'
import { transaction } from '@reconplus/messaging/database.js'
import { backoff } from '@reconplus/messaging/delivery.js'
import { observe } from './observations.js'
import { validateEvidence, EvidenceConflict } from './dispatch.js'
import { pauseProvider, ProviderUnavailable } from './throttle.js'

/** @typedef {Parameters<typeof import('./dispatch.js').dispatchOne>[0]} Worker */

/** @param {number} ageMs @param {number} polls @param {number} throttle */
export function schedule(ageMs, polls, throttle) {
  const escalated = ageMs >= 900000
  return {
    escalated,
    delay: Math.max(escalated ? 300000 : 15000, backoff(polls), throttle),
  }
}

/** @param {Worker} worker @param {Date} at */
async function claim({ db, leaseMs }, at) {
  const lease = randomUUID()
  const {
    rows: [row],
  } = await db.query(
    `WITH due AS (
      SELECT j.payment_id,a.gateway,o.order_ref,o.currency,o.amount_paise,a.correlation_id,b.scenario_id
      FROM app.dispatch_jobs j JOIN app.attempts a ON j.payment_id=a.id JOIN app.orders o ON a.order_id=o.id
      LEFT JOIN app.demo_bursts b ON b.id=a.burst_id
      WHERE j.completed_at IS NOT NULL AND j.poll_after<=$1
      AND (j.lease_until IS NULL OR j.lease_until<=clock_timestamp()) AND a.status='PENDING'
      AND a.review_reason IS DISTINCT FROM 'PROVIDER_CONFLICT'
      AND NOT EXISTS (SELECT FROM app.provider_pauses WHERE gateway=a.gateway AND until_at>clock_timestamp())
      AND NOT EXISTS (SELECT FROM app.failed_deliveries WHERE payment_id=a.id AND status<>'RESOLVED')
      ORDER BY j.poll_after,j.payment_id LIMIT 1 FOR UPDATE OF j SKIP LOCKED
    )
    UPDATE app.dispatch_jobs j SET polls=polls+1, lease_token=$2,
    lease_until=clock_timestamp()+$3 * interval '1 millisecond'
    FROM due WHERE due.payment_id=j.payment_id RETURNING due.*,j.pending_since,j.polls`,
    [at, lease, leaseMs],
  )
  if (!row) return null
  const request = charge.parse({
    requestRef: row.payment_id,
    ...(row.scenario_id ? { scenarioId: row.scenario_id } : {}),
    orderRef: row.order_ref,
    currency: row.currency,
    gateway: row.gateway,
    amountPaise: row.amount_paise,
  })
  return {
    request,
    lease,
    correlationId: String(row.correlation_id),
    polls: Number(row.polls),
    age: at.getTime() - row.pending_since.getTime(),
  }
}

/** @param {Worker} worker @param {Date} [at] */
export async function pollOne(worker, at = new Date()) {
  const job = await claim(worker, at)
  if (!job) return false
  const { request, lease, polls, age, correlationId } = job
  const id = request.requestRef
  let evidence = null,
    code = 'MISSING',
    throttle = 0
  try {
    const response = await fetch(
      worker.base + '/internal/v1/operations/' + id,
      {
        headers: {
          authorization: 'Bearer ' + worker.token,
          'x-correlation-id': correlationId,
        },
        redirect: 'error',
        signal: AbortSignal.timeout(worker.timeoutMs),
      },
    )
    if (response.ok) evidence = validateEvidence(request, await response.json())
    else {
      await response.body?.cancel()
      if (response.status !== 404) throw new ProviderUnavailable(response)
    }
  } catch (error) {
    if (error instanceof EvidenceConflict || error instanceof SyntaxError)
      code = 'PROVIDER_CONFLICT'
    else {
      code = error instanceof ProviderUnavailable ? error.code : 'UNAVAILABLE'
      throttle = Math.max(
        backoff(polls),
        error instanceof ProviderUnavailable ? error.delay : 0,
      )
    }
  }

  const result = evidence
  const { escalated, delay } = schedule(age, polls, throttle)
  const outcome = await transaction(worker.db, async (client) => {
    await client.query('SELECT pg_advisory_xact_lock(hashtextextended($1,0))', [
      id,
    ])
    const fenced = await client.query(
      `UPDATE app.dispatch_jobs SET lease_token=NULL,lease_until=NULL,
       poll_after=CASE WHEN poll_after IS NOT NULL THEN clock_timestamp()+$3 * interval '1 millisecond' END
       WHERE payment_id=$1 AND lease_token=$2 AND lease_until>clock_timestamp() RETURNING poll_after`,
      [id, lease, delay],
    )
    if (!fenced.rowCount || !fenced.rows[0].poll_after) return 'SUPERSEDED'
    if (
      (
        await client.query(
          "SELECT FROM app.failed_deliveries WHERE payment_id=$1 AND status<>'RESOLVED'",
          [id],
        )
      ).rowCount
    )
      return 'BLOCKED'
    if (throttle) await pauseProvider(client, request.gateway, throttle)
    let verdict = code
    if (result) {
      verdict = await observe(
        client,
        {
          ...request,
          providerId: result.providerId,
          kind: result.status,
          occurredAt: result.observedAt,
        },
        lease,
      )
    } else if (code === 'PROVIDER_CONFLICT' || escalated) {
      await client.query(
        `UPDATE app.attempts SET review_reason=$2,updated_at=clock_timestamp()
         WHERE id=$1 AND status='PENDING' AND review_reason IS DISTINCT FROM 'PROVIDER_CONFLICT'`,
        [id, code === 'PROVIDER_CONFLICT' ? code : 'RECOVERY_OVERDUE'],
      )
    }
    await client.query(
      'INSERT INTO app.lookup_history(id,payment_id,outcome,evidence) VALUES($1,$2,$3,$4)',
      [lease, id, verdict, result],
    )
    return verdict
  })
  worker.log.info(
    { correlationId, code: outcome, attempt: polls },
    'payment status lookup',
  )
  return true
}

/** @param {Worker} worker @param {AbortSignal} signal */
export async function sweep(worker, signal) {
  while (!signal.aborted) {
    try {
      // A provider pause can outlast the review deadline. Escalate even when
      // a new HTTP request is not yet allowed.
      await worker.db.query(
        `UPDATE app.attempts a SET review_reason='RECOVERY_OVERDUE',updated_at=clock_timestamp()
         FROM app.dispatch_jobs j WHERE a.id=j.payment_id AND a.status='PENDING'
         AND j.pending_since<=now()-interval '15 minutes'
         AND (a.review_reason IS NULL OR a.review_reason='OUTCOME_UNKNOWN')`,
      )
      for (let i = 0; i < 100 && !signal.aborted; i++)
        if (!(await pollOne(worker))) break
    } catch {
      worker.log.error(
        { component: 'sweeper' },
        'payment status sweep interrupted',
      )
    }
    await sleep(process.env.SANDBOX_STORE === '1' ? 1000 : 15000, undefined, {
      signal,
    }).catch(() => {})
  }
}
