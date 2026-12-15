import { z } from 'zod'
import { ref } from '@reconplus/contracts/provider.js'
import { ApiError } from '@reconplus/observability/index.js'

/** @typedef {import('pg').Pool} Pool */
const asOf = z.iso.datetime().default(() => new Date().toISOString())
const account = z.string().regex(/^[A-Z_:]{1,64}$/)
export const cutoff = z.strictObject({ asOf })
export const controls = cutoff.extend({ paymentId: ref.optional() })
export const journalQuery = controls.extend({
  account: account.optional(),
  cursor: z
    .string()
    .regex(/^[A-Za-z0-9_-]{1,512}$/)
    .optional(),
  limit: z
    .string()
    .regex(/^(?:[1-9]\d?|100)$/)
    .default('25')
    .transform(Number),
})
const position = z.tuple([z.iso.datetime(), ref])

/** @param {Pool} db @param {string} at */
export async function trialBalance(db, at) {
  const { rows } = await db.query(
    `WITH activity AS (
      SELECT p.account_id,sum(p.amount) FILTER (WHERE side='DEBIT') AS dr,
        sum(p.amount) FILTER (WHERE side='CREDIT') AS cr
      FROM app.postings p JOIN app.journals j ON j.id=p.journal_id
      WHERE j.sealed AND j.effective_at<=$1 GROUP BY p.account_id
    )
    SELECT a.*,coalesce(dr,0)::text AS "debitPaise",coalesce(cr,0)::text AS "creditPaise",
      (coalesce(dr,0)-coalesce(cr,0))::text AS "balancePaise"
    FROM app.accounts a LEFT JOIN activity ON activity.account_id=a.id ORDER BY a.id`,
    [at],
  )
  let dr = 0n,
    cr = 0n,
    netDr = 0n,
    netCr = 0n
  for (const row of rows) {
    dr += BigInt(row.debitPaise)
    cr += BigInt(row.creditPaise)
    const balance = BigInt(row.balancePaise)
    if (balance > 0n) netDr += balance
    else netCr -= balance
  }
  return {
    asOf: at,
    currency: 'INR',
    accounts: rows,
    debitPaise: String(dr),
    creditPaise: String(cr),
    debitBalancePaise: String(netDr),
    creditBalancePaise: String(netCr),
    driftPaise: String(dr - cr),
    balanced: dr === cr,
  }
}

/** @param {Pool} db @param {z.infer<typeof journalQuery>} query */
export async function journals(
  db,
  { asOf, account, paymentId, cursor, limit },
) {
  let pivot
  if (cursor) {
    try {
      pivot = position.parse(
        JSON.parse(Buffer.from(cursor, 'base64url').toString('utf8')),
      )
    } catch {
      throw new ApiError('INVALID')
    }
  }
  const { rows } = await db.query(
    `WITH page AS (
      SELECT j.* FROM app.journals j WHERE sealed AND effective_at<=$1
        AND ($2::uuid IS NULL OR payment_id=$2)
        AND ($3::text IS NULL OR EXISTS(SELECT FROM app.postings WHERE journal_id=j.id AND account_id=$3))
        AND ($4::timestamptz IS NULL OR (effective_at,id)<($4,$5::uuid))
      ORDER BY effective_at DESC,id DESC LIMIT $6
    )
    SELECT j.id,j.business_key AS "businessKey",j.kind,j.fingerprint,j.payment_id AS "paymentId",
      j.gateway,j.provider_id AS "providerId",j.currency,j.source_id AS "sourceId",
      j.refund_id AS "refundId",j.reversal_of AS "reversalOf",
      j.bank_id AS "bankId",j.payout_id AS "payoutId",j.movement_id AS "movementId",
      j.effective_at AS "effectiveAt",j.recorded_at AS "recordedAt",j.sealed,
      lines.*
    FROM page j CROSS JOIN LATERAL (
      SELECT jsonb_agg(jsonb_build_object('accountId',account_id,'side',side,'amountPaise',amount::text)
          ORDER BY line_no) AS postings,
        (sum(amount) FILTER (WHERE side='DEBIT'))::text AS "debitPaise",
        (sum(amount) FILTER (WHERE side='CREDIT'))::text AS "creditPaise"
      FROM app.postings WHERE journal_id=j.id
    ) lines ORDER BY j.effective_at DESC,j.id DESC`,
    [asOf, paymentId, account, pivot?.[0], pivot?.[1], limit + 1],
  )
  const items = rows.slice(0, limit)
  const last = items.at(-1)
  const nextCursor =
    rows.length > limit
      ? Buffer.from(JSON.stringify([last.effectiveAt, last.id])).toString(
          'base64url',
        )
      : null
  return { asOf, items, nextCursor }
}
