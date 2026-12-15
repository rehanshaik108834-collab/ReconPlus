import { controlPage } from '@reconplus/contracts/payments.js'
import { isDeepStrictEqual } from 'node:util'
import { ApiError } from '@reconplus/observability/index.js'

/** @typedef {import('pg').Pool} Pool */
/** @typedef {{asOf:string,paymentId?:string}} Filter */
/** @typedef {import('zod').infer<typeof controlPage>['items'][number]} Movement */

/** Keep source and books independent, and never hold a connection during HTTP.
 * @param {string} token @param {Filter} filter @param {AbortSignal} signal */
async function* source(token, { asOf, paymentId }, signal) {
  const url = new URL('http://payments:4001/internal/v1/capture-controls')
  url.searchParams.set('asOf', asOf)
  if (paymentId) url.searchParams.set('paymentId', paymentId)
  for (;;) {
    const response = await fetch(url, {
      headers: { authorization: 'Bearer ' + token },
      redirect: 'error',
      signal,
    })
    if (!response.ok) {
      await response.body?.cancel()
      throw new ApiError('UNAVAILABLE')
    }
    const { items } = controlPage.parse(await response.json())
    for (const item of items) {
      if (item.paymentId <= (url.searchParams.get('after') ?? ''))
        throw new ApiError('UNAVAILABLE')
      yield item
      url.searchParams.set('after', item.paymentId)
    }
    if (items.length < 100) return
  }
}

/** @param {Pool} db @param {Filter} filter @param {AbortSignal} signal */
async function* books(db, { asOf, paymentId }, signal) {
  /** @type {string|null} */
  let after = null
  for (;;) {
    signal.throwIfAborted()
    /** @type {{rows:(Movement & {receivablePaise:string})[]}} */
    const { rows } = await db.query(
      `WITH page AS (
        SELECT payment_id FROM app.journals WHERE sealed AND kind IN ('CAPTURE','CHARGES','REFUND') AND effective_at<=$1
          AND ($2::uuid IS NULL OR payment_id>$2) AND ($3::uuid IS NULL OR payment_id=$3)
        GROUP BY payment_id ORDER BY payment_id LIMIT 100
      )
      SELECT j.payment_id AS "paymentId",max(j.gateway) AS gateway,max(j.provider_id) FILTER (WHERE j.kind='CAPTURE') AS "providerId",
        coalesce(jsonb_agg(jsonb_build_object('refundId',j.refund_id,'providerId',j.provider_id,
          'amountPaise',p.amount::text) ORDER BY j.refund_id) FILTER (WHERE p.account_id='SALES_RETURNS'),'[]') AS refunds,
        coalesce(sum(p.amount) FILTER (WHERE p.account_id='SALES' AND p.side='CREDIT'),0)::text AS "grossPaise",
        coalesce(sum(p.amount) FILTER (WHERE p.account_id='PROCESSING_FEE' AND p.side='DEBIT'),0)::text AS "feePaise",
        coalesce(sum(p.amount) FILTER (WHERE p.account_id='FEE_TAX' AND p.side='DEBIT'),0)::text AS "taxPaise",
        coalesce(sum(CASE WHEN side='DEBIT' THEN amount ELSE -amount END)
          FILTER (WHERE p.account_id='RECEIVABLE:'||j.gateway),0)::text AS "receivablePaise"
      FROM page JOIN app.journals j USING(payment_id) JOIN app.postings p ON p.journal_id=j.id
      WHERE j.sealed AND j.kind IN ('CAPTURE','CHARGES','REFUND') AND j.effective_at<=$1 GROUP BY j.payment_id ORDER BY j.payment_id`,
      [asOf, after, paymentId],
    )
    for (const row of rows) {
      yield row
      after = row.paymentId
    }
    if (rows.length < 100) return
  }
}

/** @param {Movement} item */
function returned(item) {
  return item.refunds.reduce((sum, r) => sum + BigInt(r.amountPaise), 0n)
}
function totals() {
  let count = 0,
    refundCount = 0,
    refunds = 0n,
    gross = 0n,
    fee = 0n,
    tax = 0n
  return {
    /** @param {Movement} item */
    add(item) {
      count++
      refundCount += item.refunds.length
      refunds += returned(item)
      gross += BigInt(item.grossPaise)
      fee += BigInt(item.feePaise)
      tax += BigInt(item.taxPaise)
    },
    report: () => ({
      count,
      grossPaise: String(gross),
      feePaise: String(fee),
      taxPaise: String(tax),
      refundCount,
      refundPaise: String(refunds),
      netPaise: String(gross - fee - tax - refunds),
    }),
  }
}

/** Merge in payment ID order so offsetting errors never cancel.
 * @param {Pool} db @param {string} token @param {Filter} filter */
export async function completeness(db, token, filter) {
  const signal = AbortSignal.timeout(15000)
  const payments = source(token, filter, signal),
    ledger = books(db, filter, signal)
  const expected = totals(),
    posted = totals()
  /** @type {{paymentId:string,code:string}[]} */
  const examples = []
  let differences = 0
  /** @param {string} paymentId @param {string} code */
  function flag(paymentId, code) {
    differences++
    if (examples.length < 100) examples.push({ paymentId, code })
  }
  try {
    let a = await payments.next(),
      b = await ledger.next()
    while (!a.done || !b.done) {
      if (!a.done && (b.done || a.value.paymentId < b.value.paymentId)) {
        expected.add(a.value)
        flag(a.value.paymentId, 'MISSING_JOURNAL')
        a = await payments.next()
      } else if (!b.done && (a.done || b.value.paymentId < a.value.paymentId)) {
        posted.add(b.value)
        flag(b.value.paymentId, 'UNEXPECTED_JOURNAL')
        b = await ledger.next()
      } else if (!a.done && !b.done) {
        const item = a.value,
          entry = b.value
        expected.add(item)
        posted.add(entry)
        if (
          item.gateway !== entry.gateway ||
          item.providerId !== entry.providerId ||
          item.grossPaise !== entry.grossPaise ||
          item.feePaise !== entry.feePaise ||
          item.taxPaise !== entry.taxPaise ||
          !isDeepStrictEqual(item.refunds, entry.refunds) ||
          BigInt(item.grossPaise) -
            BigInt(item.feePaise) -
            BigInt(item.taxPaise) -
            returned(item) !==
            BigInt(entry.receivablePaise)
        )
          flag(item.paymentId, 'JOURNAL_MISMATCH')
        a = await payments.next()
        b = await ledger.next()
      }
    }
    const {
      rows: [issues],
    } = await db.query(
      `SELECT count(*) AS unresolved FROM app.failed_deliveries
       WHERE status<>'RESOLVED' AND ($1::uuid IS NULL OR payment_id=$1)`,
      [filter.paymentId],
    )
    return {
      ...filter,
      currency: 'INR',
      expected: expected.report(),
      posted: posted.report(),
      differences,
      examples,
      unresolvedDeliveries: issues.unresolved,
      complete: differences === 0 && issues.unresolved === '0',
    }
  } catch {
    throw new ApiError('UNAVAILABLE')
  }
}
