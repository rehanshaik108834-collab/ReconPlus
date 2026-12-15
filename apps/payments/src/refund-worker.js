import { randomUUID } from 'node:crypto'
import { setTimeout as sleep } from 'node:timers/promises'
import { transaction } from '@reconplus/messaging/database.js'
import { backoff } from '@reconplus/messaging/delivery.js'
import { refund, refundOperation } from '@reconplus/contracts/provider.js'
import { EvidenceConflict, providerRequest } from './dispatch.js'
import { transitionRefund, observeRefund, flagRefund } from './refunds.js'
import { pauseProvider, ProviderUnavailable } from './throttle.js'
import { schedule } from './sweeper.js'

/** @typedef {Parameters<typeof providerRequest>[0]} Worker */
/** @param {Worker} worker */
async function claim({ db, leaseMs }) {
  return transaction(db, async (client) => {
    const {
      rows: [r],
    } =
      await client.query(`SELECT r.*,a.provider_id AS charge_id,o.order_ref,o.currency
 FROM app.refunds r JOIN app.attempts a ON a.id=r.payment_id JOIN app.orders o ON o.id=a.order_id
 WHERE r.status IN ('REQUESTED','PENDING') AND r.next_at<=now()
 AND (r.lease_until IS NULL OR r.lease_until<=now()) AND r.review_reason IS DISTINCT FROM 'PROVIDER_CONFLICT'
 AND NOT EXISTS (SELECT FROM app.provider_pauses WHERE gateway=r.gateway AND until_at>now())
 AND NOT EXISTS (SELECT FROM app.failed_deliveries WHERE payment_id=r.id AND status<>'RESOLVED')
 ORDER BY r.next_at,r.id LIMIT 1 FOR UPDATE OF r SKIP LOCKED`)
    if (!r) return null
    const request = refund.parse({
      requestRef: r.id,
      orderRef: r.order_ref,
      gateway: r.gateway,
      currency: r.currency,
      chargeProviderId: r.charge_id,
      amountPaise: r.amount_paise,
    })
    const lease = randomUUID()
    if (r.status === 'REQUESTED')
      await transitionRefund(client, r.id, 'PENDING')
    await client.query(
      `UPDATE app.refunds SET runs=runs+1,lease_token=$2,
 lease_until=clock_timestamp()+$3*interval '1 millisecond' WHERE id=$1`,
      [r.id, lease, leaseMs],
    )
    return {
      request,
      lease,
      runs: Number(r.runs) + 1,
      correlationId: String(r.correlation_id),
      readOnly: !!r.provider_id || r.runs >= 4,
      age: Date.now() - r.created_at.getTime(),
    }
  })
}

/** @param {import('zod').infer<typeof refund>} request @param {unknown} value */
export function validateRefund(request, value) {
  const parsed = refundOperation.safeParse(value)
  if (!parsed.success) throw new EvidenceConflict()
  const r = parsed.data
  if (
    r.requestRef !== request.requestRef ||
    r.orderRef !== request.orderRef ||
    r.gateway !== request.gateway ||
    r.method !== (request.gateway === 'MOCK_STRIPE' ? 'CARD' : 'UPI') ||
    r.chargeProviderId !== request.chargeProviderId ||
    r.amountPaise !== request.amountPaise ||
    r.providerId === r.chargeProviderId
  )
    throw new EvidenceConflict()
  return r
}

/** @param {Worker} worker */
async function dispatchOne(worker) {
  const job = await claim(worker)
  if (!job) return false
  const { request, runs, readOnly, age } = job
  const id = request.requestRef
  let conflict = false,
    throttle = 0
  /** @type {{initial:boolean,evidence:ReturnType<typeof validateRefund>}|undefined} */
  let result
  try {
    const { value, initial } = await providerRequest(worker, job, readOnly)
    result = { initial, evidence: validateRefund(request, value) }
  } catch (error) {
    conflict = error instanceof EvidenceConflict || error instanceof SyntaxError
    if (error instanceof ProviderUnavailable)
      throttle = Math.max(
        error.delay,
        error.code === 'THROTTLED' ? backoff(runs) : 0,
      )
    worker.log.warn(
      { refundId: id, runs, conflict },
      'refund outcome requires verification',
    )
  }
  const recovery = schedule(age, runs, throttle)
  const delay = result?.initial
    ? 60000
    : readOnly || runs >= 4
      ? recovery.delay
      : backoff(runs)
  await transaction(worker.db, async (client) => {
    const held = await client.query(
      `UPDATE app.refunds SET lease_token=NULL,lease_until=NULL,
 next_at=now()+$3*interval '1 millisecond' WHERE id=$1 AND lease_token=$2 AND lease_until>clock_timestamp()`,
      [id, job.lease, delay],
    )
    if (!held.rowCount) return
    if (throttle) await pauseProvider(client, request.gateway, throttle)
    if (conflict) await flagRefund(client, id)
    else if (result)
      await observeRefund(client, result.evidence, null, result.initial)
    else
      await client.query(
        `UPDATE app.refunds SET review_reason=$2 WHERE id=$1 AND status='PENDING'
 AND review_reason IS DISTINCT FROM 'PROVIDER_CONFLICT'`,
        [id, recovery.escalated ? 'RECOVERY_OVERDUE' : 'OUTCOME_UNKNOWN'],
      )
  })
  return true
}

/** @param {Worker} worker @param {()=>boolean} accepting */
export async function dispatchRefunds(worker, accepting) {
  while (accepting()) {
    try {
      if (!(await dispatchOne(worker))) await sleep(250)
    } catch (error) {
      worker.log.error(
        { code: /** @type {{code?:string}} */ (error)?.code },
        'refund dispatch transaction failed',
      )
      await sleep(1000)
    }
  }
}
