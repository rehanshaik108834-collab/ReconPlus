import { sourcePredicate, sourceValues } from './sources.js'
import { sandboxScope } from '@reconplus/contracts/sandbox.js'
import express from 'express'
import { z } from 'zod'
import { ApiError } from '@reconplus/observability/index.js'

const interval = z
  .strictObject({
    sandboxScope,
    from: z.iso.datetime().optional(),
    to: z.iso.datetime().optional(),
    asOf: z.iso.datetime(),
  })
  .refine((q) => !q.from || !q.to || Date.parse(q.from) < Date.parse(q.to))
const position = z.tuple([z.iso.datetime(), z.uuid(), z.string().max(32)])
/** @param {import('pg').Pool} db */
export function insights(db) {
  const router = express.Router()
  router.get('/', async (req, res) => {
    const query = interval.safeParse(req.query)
    if (!query.success) throw new ApiError('INVALID')
    const { rows } = await db.query(
      `WITH scope AS (SELECT a.id,a.burst_id,a.status,a.created_at,o.amount_paise,a.expected_fee,a.expected_tax
 FROM app.attempts a JOIN app.orders o ON o.id=a.order_id WHERE o.merchant_id='demo'), selected AS (SELECT * FROM scope a WHERE ${sourcePredicate(4)}),
 bounds AS (SELECT coalesce($1::timestamptz,'-infinity') lo,coalesce($2::timestamptz,now()) hi)
 SELECT $3::timestamptz AS "asOf",
 (SELECT coalesce(json_agg(d ORDER BY d.day),'[]') FROM (
 SELECT (created_at AT TIME ZONE 'Asia/Kolkata')::date AS day,
 count(*) FILTER (WHERE status='CAPTURED') AS captured,
 count(*) FILTER (WHERE status='FAILED') AS failed,
 count(*) FILTER (WHERE status IN ('CREATED','PENDING')) AS pending,
 coalesce(sum(amount_paise) FILTER (WHERE status='CAPTURED'),0)::text AS "amountPaise"
 FROM selected WHERE created_at>=greatest(lo,hi-interval '31 days') AND created_at<hi GROUP BY 1
 ) d) AS activity,
 (SELECT coalesce(sum(s.amount_paise::numeric-s.expected_fee-s.expected_tax),0)
 FROM scope s JOIN app.state_history h ON h.payment_id=s.id
 WHERE h.to_state='CAPTURED' AND occurred_at<=$3) -
 (SELECT coalesce(sum(r.amount_paise),0) FROM scope s JOIN app.refunds r ON r.payment_id=s.id
 JOIN app.refund_history h ON h.refund_id=r.id WHERE h.to_state='SUCCEEDED' AND occurred_at<=$3) AS "netExpectedPaise",
 (SELECT count(*) FROM scope WHERE status='PENDING') AS pending,
 (SELECT min(created_at) FROM scope WHERE status='PENDING') AS "oldestPendingAt",
 (SELECT coalesce(sum(s.amount_paise),0)::text FROM selected s JOIN app.state_history h ON h.payment_id=s.id
 WHERE h.to_state='CAPTURED' AND occurred_at>=lo AND occurred_at<hi) AS "capturedPaise",
 (SELECT coalesce(sum(r.amount_paise),0)::text FROM selected s JOIN app.refunds r ON r.payment_id=s.id
 JOIN app.refund_history h ON h.refund_id=r.id WHERE h.to_state='SUCCEEDED' AND occurred_at>=lo AND occurred_at<hi) AS "refundedPaise",
 (SELECT count(*) FROM scope s JOIN app.lookup_history l ON l.payment_id=s.id WHERE l.outcome='APPLIED'
 AND checked_at>=lo AND checked_at<hi) AS recoveries FROM bounds`,
      [
        query.data.from,
        query.data.to,
        query.data.asOf,
        ...sourceValues(query.data.sandboxScope),
      ],
    )
    res.json(rows[0])
  })
  router.get('/:id', async (req, res) => {
    const id = z.uuid().safeParse(req.params.id)
    if (!id.success) throw new ApiError('INVALID')
    let pivot
    if (req.query.cursor !== undefined) {
      try {
        const cursor = z
          .string()
          .regex(/^[\w-]{1,256}$/)
          .parse(req.query.cursor)
        pivot = position.parse(
          JSON.parse(Buffer.from(cursor, 'base64url').toString()),
        )
      } catch {
        throw new ApiError('INVALID')
      }
    }
    const { rows } = await db.query(
      `WITH parent AS (SELECT a.id FROM app.attempts a JOIN app.orders o ON o.id=a.order_id
 WHERE a.id=$1 AND o.merchant_id='demo'), children AS (SELECT id FROM app.refunds WHERE payment_id IN (SELECT id FROM parent)),
 events AS (
 SELECT occurred_at AS at,event_id AS id,'PAYMENT' AS kind,to_state AS outcome,payment_id AS subject FROM app.state_history WHERE payment_id IN (SELECT id FROM parent)
 UNION ALL SELECT occurred_at,event_id,'REFUND',to_state,refund_id FROM app.refund_history WHERE refund_id IN (SELECT id FROM children)
 UNION ALL SELECT observed_at,receipt_id,'WEBHOOK',verdict,request_ref FROM app.gateway_observations WHERE request_ref IN (SELECT id FROM parent UNION ALL SELECT id FROM children)
 UNION ALL SELECT checked_at,id,'LOOKUP',outcome,payment_id FROM app.lookup_history WHERE payment_id IN (SELECT id FROM parent))
 SELECT to_char(at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS "occurredAt",id,kind,outcome,subject
 FROM events WHERE $2::timestamptz IS NULL OR (at,id,kind)<($2,$3::uuid,$4::text) ORDER BY at DESC,id DESC,kind DESC LIMIT 51`,
      [id.data, pivot?.[0], pivot?.[1], pivot?.[2]],
    )
    const items = rows.slice(0, 50),
      last = items.at(-1)
    res.json({
      items,
      nextCursor:
        rows.length > 50
          ? Buffer.from(
              JSON.stringify([last.occurredAt, last.id, last.kind]),
            ).toString('base64url')
          : null,
    })
  })
  return router
}
