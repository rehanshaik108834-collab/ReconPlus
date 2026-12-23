import { guidePattern } from '@reconplus/contracts/sandbox.js'
import { controlQuery } from '@reconplus/contracts/payments.js'
import { ApiError } from '@reconplus/observability/index.js'
import { scope } from '@reconplus/contracts/settlement.js'

/** Independent population checkpoint, including unpublished movements.
 * @param {import('pg').Pool} db @returns {import('express').RequestHandler} */
export function movementControls(db) {
  return async (req, res) => {
    const parsed = scope.safeParse(req.query)
    if (!parsed.success) throw new ApiError('INVALID')
    const { gateway, businessDate } = parsed.data
    const {
      rows: [control],
    } = await db.query(
      `WITH movements AS (
 SELECT h.event_id,h.occurred_at,o.order_ref FROM app.state_history h JOIN app.attempts a ON a.id=h.payment_id JOIN app.orders o ON o.id=a.order_id
 WHERE a.gateway=$1 AND h.to_state='CAPTURED'
 UNION ALL SELECT h.event_id,h.occurred_at,o.order_ref FROM app.refund_history h JOIN app.refunds r ON r.id=h.refund_id JOIN app.attempts a ON a.id=r.payment_id JOIN app.orders o ON o.id=a.order_id
 WHERE r.gateway=$1 AND h.to_state='SUCCEEDED')
 SELECT count(*) AS count,encode(sha256(convert_to(coalesce(string_agg(event_id::text,',' ORDER BY event_id),''),'UTF8')),'hex') AS digest
 FROM movements WHERE CASE WHEN $3::text IS NOT NULL AND order_ref ~ $3 THEN substring(order_ref from $3)::date=$2::date ELSE occurred_at>=($2::date::timestamp AT TIME ZONE 'Asia/Kolkata')
 AND occurred_at<(($2::date+1)::timestamp AT TIME ZONE 'Asia/Kolkata') END`,
      [
        gateway,
        businessDate,
        process.env.SANDBOX_STORE === '1' ? guidePattern : null,
      ],
    )
    res.json(control)
  }
}

/** Independent capture evidence, including captures whose outbox has yet to publish.
 * @param {import('pg').Pool} db @returns {import('express').RequestHandler} */
export function captureControls(db) {
  return async (req, res) => {
    const query = controlQuery.safeParse(req.query)
    if (!query.success) throw new ApiError('INVALID')
    const { asOf, after, paymentId } = query.data
    const { rows } = await db.query(
      `SELECT a.id AS "paymentId",a.gateway,a.provider_id AS "providerId",o.amount_paise AS "grossPaise",
          a.expected_fee AS "feePaise",a.expected_tax AS "taxPaise",
          (SELECT coalesce(jsonb_agg(jsonb_build_object('refundId',r.id,'providerId',r.provider_id,
           'amountPaise',r.amount_paise::text) ORDER BY r.id),'[]') FROM app.refunds r
           JOIN app.refund_history rh ON rh.refund_id=r.id AND rh.to_state='SUCCEEDED'
           WHERE r.payment_id=a.id AND rh.occurred_at<=$1) AS refunds
       FROM app.attempts a JOIN app.orders o ON o.id=a.order_id
       JOIN app.state_history h ON h.payment_id=a.id AND h.to_state='CAPTURED'
       WHERE a.status='CAPTURED' AND h.occurred_at<=$1 AND ($2::uuid IS NULL OR a.id>$2)
         AND ($3::uuid IS NULL OR a.id=$3)
       ORDER BY a.id LIMIT 100`,
      [asOf, after, paymentId],
    )
    res.json({ items: rows })
  }
}
