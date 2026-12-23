import { recoveryPolicy } from '@reconplus/contracts/sandbox.js'
import { randomUUID } from 'node:crypto'
import { setTimeout as sleep } from 'node:timers/promises'
import { charge, operation } from '@reconplus/contracts/provider.js'
import { transaction } from '@reconplus/messaging/database.js'
import { backoff } from '@reconplus/messaging/delivery.js'
import { bindProvider, record } from './state.js'
import { pauseProvider, ProviderUnavailable } from './throttle.js'

/** @typedef {import('pg').Pool} Pool */
/** @typedef {import('zod').infer<typeof charge>} Charge */
/** @typedef {import('zod').infer<typeof operation>} Operation */
/** @typedef {{db:Pool,base:string,token:string,timeoutMs:number,leaseMs:number,log:import('pino').Logger}} Worker */

export class EvidenceConflict extends Error {}

/** @param {Charge} request @param {unknown} value */
export function validateEvidence(request, value) {
  const parsed = operation.safeParse(value)
  if (!parsed.success) throw new EvidenceConflict('Invalid gateway response')
  const r = parsed.data
  if (
    r.requestRef !== request.requestRef ||
    (request.scenarioId !== undefined && r.scenarioId !== request.scenarioId) ||
    r.orderRef !== request.orderRef ||
    r.gateway !== request.gateway ||
    r.currency !== request.currency ||
    r.amountPaise !== request.amountPaise ||
    r.method !== (request.gateway === 'MOCK_STRIPE' ? 'CARD' : 'UPI') ||
    !/^[a-zA-Z0-9_-]{1,128}$/.test(r.providerId)
  )
    throw new EvidenceConflict('Mismatched gateway response')
  return r
}

/** @param {Worker} worker */
async function claim({ db, leaseMs }) {
  return transaction(db, async (client) => {
    const {
      rows: [job],
    } = await client.query({
      name: 'next-payment-dispatch',
      text: `WITH job AS (
 SELECT j.payment_id,j.runs FROM app.dispatch_jobs j
 WHERE j.completed_at IS NULL AND j.next_at<=now() AND (j.lease_until IS NULL OR j.lease_until<=now())
 AND (SELECT a.status IN ('CREATED','PENDING')
 AND a.review_reason IS DISTINCT FROM 'PROVIDER_CONFLICT'
 AND NOT EXISTS (SELECT FROM app.provider_pauses WHERE gateway=a.gateway AND until_at>now())
 AND NOT EXISTS (SELECT FROM app.failed_deliveries WHERE payment_id=a.id AND status<>'RESOLVED')
 FROM app.attempts a WHERE a.id=j.payment_id)
 ORDER BY j.next_at,j.payment_id LIMIT 1 FOR UPDATE OF j SKIP LOCKED)
 SELECT j.payment_id,j.runs,a.gateway,a.status,a.correlation_id,o.order_ref,o.amount_paise,o.currency,b.scenario_id
 FROM job j JOIN app.attempts a ON j.payment_id=a.id JOIN app.orders o ON a.order_id=o.id
 LEFT JOIN app.demo_bursts b ON b.id=a.burst_id`,
    })
    if (!job) return null
    const request = charge.parse({
      requestRef: job.payment_id,
      ...(job.scenario_id ? { scenarioId: job.scenario_id } : {}),
      orderRef: job.order_ref,
      amountPaise: job.amount_paise,
      currency: job.currency,
      gateway: job.gateway,
    })
    const lease = randomUUID()
    const first = job.status === 'CREATED'
    if (first) await record(client, request.requestRef, 'PENDING')
    // Anchor recovery to the first dispatch even if the lease expires.
    await client.query(
      `UPDATE app.dispatch_jobs SET runs=runs+1,lease_token=$2,
 pending_since=CASE WHEN $4 THEN now() ELSE pending_since END,
 poll_after=CASE WHEN $4 THEN now()+$5::integer * interval '1 millisecond' ELSE poll_after END,
 lease_until=clock_timestamp()+$3 * interval '1 millisecond' WHERE payment_id=$1`,
      [
        request.requestRef,
        lease,
        leaseMs,
        first,
        recoveryPolicy(
          request.orderRef,
          process.env.SANDBOX_STORE === '1' && !request.scenarioId,
        )?.lookupMs ?? 60000,
      ],
    )
    return {
      request,
      lease,
      runs: Number(job.runs) + 1,
      correlationId: String(job.correlation_id),
    }
  })
}
/** @typedef {NonNullable<Awaited<ReturnType<typeof claim>>>} Job */

/** @param {Worker} worker @param {Pick<Job,'runs'|'correlationId'> & {request:Charge|import('zod').infer<typeof import('@reconplus/contracts/provider.js').refund>}} job @param {boolean} [readOnly] */
export async function providerRequest(
  { base, token, timeoutMs },
  { request, runs, correlationId },
  readOnly = false,
) {
  const headers = {
    authorization: 'Bearer ' + token,
    'x-correlation-id': correlationId,
  }
  // A previous worker may have crashed after provider commit. Always look up first.
  if (runs > 1 || readOnly) {
    const result = await fetch(
      base + '/internal/v1/operations/' + request.requestRef,
      { headers, redirect: 'error', signal: AbortSignal.timeout(timeoutMs) },
    )
    if (result.ok) return { value: await result.json(), initial: false }
    await result.body?.cancel()
    if (result.status !== 404 || readOnly) throw new ProviderUnavailable(result)
  }
  // A lookup miss permits resubmitting ONLY the same idempotent provider reference.
  const result = await fetch(
    base +
      '/internal/v1/' +
      ('chargeProviderId' in request ? 'refunds' : 'charges'),
    {
      method: 'POST',
      redirect: 'error',
      headers: {
        ...headers,
        'content-type': 'application/json',
        'idempotency-key': request.requestRef,
      },
      body: JSON.stringify(request),
      signal: AbortSignal.timeout(timeoutMs),
    },
  )
  if (result.ok) return { value: await result.json(), initial: true }
  await result.body?.cancel()
  if (result.status === 409) throw new EvidenceConflict()
  throw new ProviderUnavailable(result)
}

/** @param {Worker} worker @param {Job} job @param {Operation|null} evidence @param {boolean} conflict @param {number} throttle */
async function finish(
  { db },
  { request, lease, runs },
  evidence,
  conflict,
  throttle,
) {
  const id = request.requestRef
  const reason = conflict
    ? 'PROVIDER_CONFLICT'
    : evidence
      ? null
      : 'OUTCOME_UNKNOWN'
  await transaction(db, async (client) => {
    // After the initial request and three retries, use read-only status checks.
    const done = !!evidence || conflict || runs >= 4
    const updated = await client.query(
      `UPDATE app.dispatch_jobs SET lease_token=NULL,lease_until=NULL,
 last_error=CASE WHEN completed_at IS NULL THEN $3 ELSE last_error END,
 evidence=$4,completed_at=coalesce(completed_at,CASE WHEN $5 THEN now() END),next_at=now()+$6 * interval '1 millisecond'
 WHERE payment_id=$1 AND lease_token=$2 AND lease_until>clock_timestamp()`,
      [id, lease, reason, evidence, done, backoff(runs)],
    )
    if (!updated.rowCount) return
    if (throttle) await pauseProvider(client, request.gateway, throttle)
    const {
      rows: [row],
    } = await client.query(
      'SELECT status,provider_id,review_reason FROM app.attempts WHERE id=$1 FOR UPDATE',
      [id],
    )
    if (row.review_reason === 'PROVIDER_CONFLICT') return
    const terminal = row.status !== 'PENDING'
    const disagreement = terminal
      ? conflict ||
        (evidence &&
          (row.status !== evidence.status ||
            row.provider_id !== evidence.providerId))
      : evidence &&
        !(await bindProvider(client, id, request.gateway, evidence.providerId))
    if (disagreement) {
      await client.query(
        "UPDATE app.attempts SET review_reason='PROVIDER_CONFLICT',updated_at=clock_timestamp() WHERE id=$1",
        [id],
      )
      return
    }
    if (terminal) return
    // Success waits for signed confirmation. A definitive decline permits an explicit retry.
    if (evidence?.status === 'FAILED') return record(client, id, 'FAILED')
    if (row.review_reason === 'RECOVERY_OVERDUE' && !conflict) return
    if (row.review_reason !== reason)
      await client.query(
        'UPDATE app.attempts SET review_reason=$2,updated_at=clock_timestamp() WHERE id=$1',
        [id, reason],
      )
  })
}

/** @param {Worker} worker */
export async function dispatchOne(worker) {
  const job = await claim(worker)
  if (!job) return false
  let evidence = null,
    conflict = false,
    throttle = 0
  try {
    evidence = validateEvidence(
      job.request,
      (await providerRequest(worker, job)).value,
    )
  } catch (error) {
    conflict = error instanceof EvidenceConflict
    if (error instanceof ProviderUnavailable)
      throttle = Math.max(error.delay, backoff(job.runs))
    worker.log.warn(
      {
        attempt: job.runs,
        correlationId: job.correlationId,
        code: conflict ? 'PROVIDER_CONFLICT' : 'OUTCOME_UNKNOWN',
      },
      'dispatch needs review',
    )
  }
  await finish(worker, job, evidence, conflict, throttle)
  return true
}

/** @param {Worker} worker @param {()=>boolean} accepting */
export async function dispatch(worker, accepting) {
  while (accepting()) {
    try {
      if (!(await dispatchOne(worker))) await sleep(150)
    } catch {
      worker.log.error(
        { component: 'dispatch' },
        'dispatch database operation failed',
      )
      await sleep(1000)
    }
  }
}
