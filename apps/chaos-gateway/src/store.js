import { recoveryPolicy } from '@reconplus/contracts/sandbox.js'
import { randomUUID } from 'node:crypto'
import { isDeepStrictEqual } from 'node:util'
import { transaction } from '@reconplus/messaging/database.js'
import { ApiError } from '@reconplus/observability/index.js'
import { adapters, simulate } from './providers.js'
import {
  charge,
  refund,
  refundOperation,
  scenario,
  operation,
  commandResult,
} from './contracts.js'

/** @typedef {import('pg').Pool} Pool */
/** @typedef {import('pg').PoolClient} Client */
/** @typedef {import('./contracts.js').Charge} Charge */
/** @typedef {import('./contracts.js').Rules} Rules */
/** @typedef {import('./contracts.js').Advance} Advance */

/** @param {Pool|Client} db @param {string} ref */
export async function lookup(db, ref) {
  const {
    rows: [row],
  } = await db.query(
    'SELECT * FROM app.provider_operations WHERE request_ref=$1',
    [ref],
  )
  if (!row) return null
  const gateway = charge.shape.gateway.parse(row.gateway)
  return (row.charge_provider_id ? refundOperation : operation).parse({
    ...(row.charge_provider_id
      ? { chargeProviderId: row.charge_provider_id }
      : {}),
    requestRef: row.request_ref,
    orderRef: row.order_ref,
    providerId: row.provider_id,
    gateway,
    method: adapters[gateway].method,
    amountPaise: row.amount_paise,
    currency: row.currency,
    ...(row.scenario_id ? { scenarioId: row.scenario_id } : {}),
    status: row.status,
    observedAt: row.observed_at.toISOString(),
  })
}

/** Serialize requests for the same durable reference across replicas.
 * @param {Client} client @param {string} key */
async function lock(client, key) {
  await client.query('SELECT pg_advisory_xact_lock(hashtextextended($1,0))', [
    key,
  ])
}

/** @typedef {import('zod').infer<typeof refund>} Refund */
/** @param {Client} client @param {Refund} input */
async function checkBalance(client, input) {
  await lock(client, 'refund:' + input.chargeProviderId)
  const valid = await client.query(
    `SELECT 1 FROM app.provider_operations c
    WHERE provider_id=$1 AND gateway=$2 AND order_ref=$3 AND currency=$4 AND status='CAPTURED'
    AND c.amount_paise >= $5::bigint + (SELECT coalesce(sum(amount_paise),0)
    FROM app.provider_operations WHERE charge_provider_id=$1 AND status='SUCCEEDED')`,
    [
      input.chargeProviderId,
      input.gateway,
      input.orderRef,
      input.currency,
      input.amountPaise,
    ],
  )
  if (!valid.rowCount) throw new ApiError('CONFLICT')
}

/** @param {Pool} db @param {Charge|Refund} input */
export function executeOnce(db, input) {
  return transaction(db, async (client) => {
    await lock(client, input.requestRef)
    const previous = await lookup(client, input.requestRef)
    if (previous) {
      const schema = 'chargeProviderId' in previous ? refund : charge
      if (!isDeepStrictEqual(schema.strip().parse(previous), input))
        throw new ApiError('IDEMPOTENCY_CONFLICT')
      return previous
    }
    const isRefund = 'chargeProviderId' in input
    if (isRefund) await checkBalance(client, input)
    let rules = scenario.parse({ seed: 0 })
    // Only the isolated store's declined test card has this server-issued reference.
    if (
      process.env.SANDBOX_STORE === '1' &&
      !isRefund &&
      !input.scenarioId &&
      input.gateway === 'MOCK_STRIPE' &&
      /^PRESS-D-[a-f0-9-]{36}$/.test(input.orderRef)
    )
      rules = scenario.parse({ seed: 0, failureBps: 10000 })
    const policy = recoveryPolicy(
      input.orderRef,
      process.env.SANDBOX_STORE === '1',
    )
    if (policy && !isRefund && !input.scenarioId)
      rules = scenario.parse({ seed: 0, ...policy.delivery })
    let offset = 0
    if (input.scenarioId) {
      const {
        rows: [row],
      } = await client.query(
        'SELECT rules, offset_ms FROM app.scenarios WHERE id=$1 FOR SHARE',
        [input.scenarioId],
      )
      if (!row) throw new ApiError('NOT_FOUND')
      rules = scenario.parse(row.rules)
      offset = Number(row.offset_ms)
    }
    const simulated = simulate(input, rules)
    const status =
      isRefund && simulated.status === 'CAPTURED'
        ? 'SUCCEEDED'
        : simulated.status
    const providerId = isRefund
      ? (input.gateway === 'MOCK_STRIPE' ? 're_' : 'rfnd_') +
        randomUUID().replaceAll('-', '')
      : simulated.providerId
    const deliveries = isRefund
      ? simulated.deliveries.map((d) => ({
          ...d,
          kind: 'REFUND_' + (d.kind === 'CAPTURED' ? 'SUCCEEDED' : d.kind),
        }))
      : simulated.deliveries
    const result = (isRefund ? refundOperation : operation).parse({
      ...input,
      method: adapters[input.gateway].method,
      status,
      providerId,
      observedAt: new Date().toISOString(),
    })
    await client.query(
      `INSERT INTO app.provider_operations
 (request_ref,provider_id,gateway,order_ref,amount_paise,currency,scenario_id,status,observed_at,charge_provider_id)
 VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)`,
      [
        input.requestRef,
        providerId,
        input.gateway,
        input.orderRef,
        input.amountPaise,
        input.currency,
        input.scenarioId,
        status,
        result.observedAt,
        isRefund ? input.chargeProviderId : null,
      ],
    )
    await client.query(
      `INSERT INTO app.deliveries(event_id,copy,kind,state,request_ref,due_at)
 SELECT "eventId",copy,kind,state,$1,clock_timestamp()+($2::bigint+delay)*interval '1 millisecond'
 FROM jsonb_to_recordset($3) AS d("eventId" uuid,copy integer,kind text,state text,delay integer)`,
      [input.requestRef, offset, JSON.stringify(deliveries)],
    )
    return result
  })
}

/** @param {Pool} db @param {string} key @param {Rules|Advance} input */
export function command(db, key, input) {
  const action = 'seed' in input ? 'scenario' : 'clock'
  return transaction(db, async (client) => {
    await lock(client, action + ':' + key)
    const {
      rows: [prior],
    } = await client.query(
      'SELECT input,result FROM app.chaos_commands WHERE action=$1 AND key=$2',
      [action, key],
    )
    if (prior) {
      if (!isDeepStrictEqual(input, prior.input))
        throw new ApiError('IDEMPOTENCY_CONFLICT')
      return commandResult.parse(prior.result)
    }
    const scenarioId = 'seed' in input ? randomUUID() : input.scenarioId
    let offsetMs = 0
    if ('seed' in input) {
      await client.query('INSERT INTO app.scenarios(id,rules) VALUES($1,$2)', [
        scenarioId,
        input,
      ])
    } else {
      const {
        rows: [row],
      } = await client.query(
        'SELECT offset_ms FROM app.scenarios WHERE id=$1 FOR UPDATE',
        [scenarioId],
      )
      if (!row) throw new ApiError('NOT_FOUND')
      offsetMs = Number(row.offset_ms) + input.advanceMs
      if (offsetMs > 604800000) throw new ApiError('INVALID')
      await client.query('UPDATE app.scenarios SET offset_ms=$2 WHERE id=$1', [
        scenarioId,
        offsetMs,
      ])
    }
    const result = commandResult.parse({
      jobId: randomUUID(),
      scenarioId,
      offsetMs,
      status: 'COMPLETED',
    })
    await client.query(
      'INSERT INTO app.chaos_commands(action,key,input,result) VALUES($1,$2,$3,$4)',
      [action, key, input, result],
    )
    return result
  })
}
