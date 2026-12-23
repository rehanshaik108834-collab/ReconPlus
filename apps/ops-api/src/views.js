import { sandboxScope } from '@reconplus/contracts/sandbox.js'
import { z } from 'zod'
import { ApiError } from '@reconplus/observability/index.js'
import { optional } from './upstream.js'
/** @typedef {import('./upstream.js').Send} Send */
/** @typedef {import('pg').QueryResultRow} Row */
/** @param {Row|null} trial */
function totals(trial) {
  if (!trial) return null
  const balances = new Map(
    trial.accounts.map((/** @type {Row} */ a) => [
      a.id,
      BigInt(a.balancePaise),
    ]),
  )
  const bank = balances.get('BANK'),
    unallocated = -balances.get('UNALLOCATED')
  const outstanding =
    balances.get('RECEIVABLE:MOCK_RAZORPAY') +
    balances.get('RECEIVABLE:MOCK_STRIPE')
  return {
    asOf: trial.asOf,
    bankReceivedPaise: String(bank),
    unallocatedPaise: String(unallocated),
    outstandingPaise: String(outstanding),
    postedNetPaise: String(outstanding + bank - unallocated),
    driftPaise: trial.driftPaise,
    balanced: trial.balanced,
  }
}
/** @param {Send} send @param {unknown} query */
export async function overview(send, query) {
  const q = z
    .strictObject({
      sandboxScope,
      from: z.iso.datetime().optional(),
      to: z.iso.datetime().optional(),
    })
    .safeParse(query)
  if (!q.success) throw new ApiError('INVALID')
  const asOf = new Date().toISOString()
  const { from, to = asOf } = q.data
  if (from && Date.parse(from) >= Date.parse(to)) throw new ApiError('INVALID')
  const range = new URLSearchParams(from ? { from, to } : { to })
  range.set('asOf', asOf)
  if (q.data.sandboxScope) range.set('sandboxScope', q.data.sandboxScope)
  const [payments, intake, trial] = await Promise.all([
    optional(
      send({
        service: 'payments',
        token: 'payments_insights',
        path: '/internal/v1/insights?' + range,
      }),
    ),
    optional(
      send({
        service: 'intake',
        token: 'intake_insights',
        path: '/internal/v1/insights',
      }),
    ),
    optional(
      send({
        service: 'ledger',
        token: 'ledger_reader',
        path: '/api/v1/ledger/trial-balance?asOf=' + asOf,
      }),
    ),
  ])
  const ledger = totals(trial)
  const unexplainedPaise =
    payments && ledger
      ? String(
          BigInt(payments.netExpectedPaise) -
            BigInt(ledger.bankReceivedPaise) -
            BigInt(ledger.outstandingPaise),
        )
      : null
  return {
    asOf,
    interval: { from: from ?? null, to },
    currency: 'INR',
    partial: !payments || !intake || !trial,
    payments,
    intake,
    ledger,
    unexplainedPaise,
  }
}
/** @param {Send} send @param {string} id @param {unknown} query @param {boolean} timeline */
export async function payment(send, id, query, timeline) {
  const q = z
    .strictObject(
      timeline
        ? {
            cursor: z
              .string()
              .regex(/^[\w-]{1,256}$/)
              .optional(),
          }
        : {},
    )
    .safeParse(query)
  if (!q.success) throw new ApiError('INVALID')
  const detail = await send({
    service: 'payments',
    token: 'merchant_token',
    path: '/api/v1/payments/' + id,
  })
  if (detail.status !== 200) return detail
  const settlements = optional(
    send({
      service: 'recon',
      token: 'recon_reader',
      path: '/api/v1/settlements/' + id,
    }),
  )
  if (!timeline) {
    const progress = await settlements
    return {
      ...detail,
      body: { ...detail.body, settlements: progress, partial: !progress },
    }
  }
  const cursor =
    'cursor' in q.data && q.data.cursor ? '?cursor=' + q.data.cursor : ''
  const [events, progress, journals] = await Promise.all([
    send({
      service: 'payments',
      token: 'payments_insights',
      path: '/internal/v1/insights/' + id + cursor,
    }),
    settlements,
    optional(
      send({
        service: 'ledger',
        token: 'ledger_reader',
        path: '/api/v1/ledger/journals?paymentId=' + id + '&limit=100',
      }),
    ),
  ])
  if (events.status !== 200) return events
  const links =
    journals?.items.map((/** @type {Row} */ j) => ({
      journalId: j.id,
      kind: j.kind,
      sourceId: j.sourceId,
      effectiveAt: j.effectiveAt,
      recordedAt: j.recordedAt,
    })) ?? null
  return {
    status: 200,
    headers: {},
    body: {
      ...events.body,
      paymentId: id,
      settlements: progress,
      journals: links,
      journalsTruncated: !!journals?.nextCursor,
      partial: !progress || !journals,
    },
  }
}
