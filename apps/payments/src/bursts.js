import express from 'express'
import { randomUUID } from 'node:crypto'
import { z } from 'zod'
import { gateway, ref } from '@reconplus/contracts/provider.js'
import { transaction } from '@reconplus/messaging/database.js'
import { ApiError, currentContext } from '@reconplus/observability/index.js'
import { createAttempt } from './store.js'

export const burst = z.strictObject({
  scenarioId: ref,
  gateway,
  count: z.int().min(1).max(100),
  holdFirst: z.boolean().default(false),
})
/** @param {import('pg').Pool} db */
export function burstRouter(db) {
  const router = express.Router()
  router.post(
    '/',
    express.json({ limit: '2kb', inflate: false }),
    async (req, res) => {
      const input = burst.safeParse(req.body)
      const key = req.get('idempotency-key')
      if (!input.success || !key || !/^[a-f0-9]{64}$/.test(key))
        throw new ApiError('INVALID')
      const { scenarioId, gateway, count, holdFirst } = input.data
      const jobId = await transaction(db, async (c) => {
        // A single admission transaction lets the normal dispatch queue drain independently.
        await c.query(
          "SELECT pg_advisory_xact_lock(hashtextextended('demo-burst',0))",
        )
        const {
          rows: [old],
        } = await c.query(
          'SELECT * FROM app.demo_bursts WHERE command_key=$1',
          [key],
        )
        if (old) {
          if (
            old.scenario_id !== scenarioId ||
            old.gateway !== gateway ||
            old.size !== count ||
            old.hold_first !== holdFirst
          )
            throw new ApiError('IDEMPOTENCY_CONFLICT')
          return old.id
        }
        const merchant = await c.query(
          "SELECT id FROM app.merchants WHERE id='demo' AND enabled",
        )
        if (!merchant.rowCount) throw new ApiError('FORBIDDEN')
        const backlog = await c.query(
          "SELECT 1 FROM app.attempts WHERE burst_id IS NOT NULL AND status IN ('CREATED','PENDING') LIMIT 1 OFFSET $1",
          [200 - count],
        )
        if (backlog.rowCount) throw new ApiError('THROTTLED')
        const id = randomUUID()
        await c.query(
          'INSERT INTO app.demo_bursts(id,command_key,scenario_id,gateway,size,hold_first) VALUES($1,$2,$3,$4,$5,$6)',
          [id, key, scenarioId, gateway, count, holdFirst],
        )
        for (let i = 1; i <= count; i++) {
          await createAttempt(
            c,
            'demo',
            String(currentContext()?.correlationId),
            {
              orderRef: 'BURST-' + id + '-' + String(i).padStart(3, '0'),
              amountPaise: String(10000 + i * 137),
              gateway,
              currency: 'INR',
            },
            { burstId: id },
          )
        }
        return id
      })
      res
        .status(202)
        .json({ jobId, scenarioId, status: 'QUEUED', count, gateway })
    },
  )
  router.get('/:id', async (req, res) => {
    const id = ref.safeParse(req.params.id)
    if (!id.success) throw new ApiError('INVALID')
    const { rows } = await db.query(
      `SELECT a.id AS "paymentId",o.order_ref AS "orderRef",a.status,
      b.gateway,b.scenario_id AS "scenarioId",a.review_reason AS "reviewReason",
      (SELECT id FROM app.failed_deliveries d WHERE d.payment_id=a.id AND d.status='QUARANTINED' ORDER BY ordinal LIMIT 1) AS "failureId",
      EXISTS(SELECT FROM app.lookup_history l WHERE l.payment_id=a.id AND l.outcome='APPLIED') AS recovered
      FROM app.demo_bursts b JOIN app.attempts a ON a.burst_id=b.id
      JOIN app.orders o ON o.id=a.order_id WHERE b.id=$1 ORDER BY o.order_ref`,
      [id.data],
    )
    if (!rows.length) throw new ApiError('NOT_FOUND')
    const captured = rows.filter((r) => r.status === 'CAPTURED').length
    const failed = rows.filter((r) => r.status === 'FAILED').length
    const pending = rows.length - captured - failed
    res.json({
      jobId: id.data,
      scenarioId: rows[0].scenarioId,
      gateway: rows[0].gateway,
      count: rows.length,
      captured,
      failed,
      pending,
      recovered: rows.filter((r) => r.recovered).length,
      status: rows.some((r) => r.reviewReason || r.failureId)
        ? 'REVIEW'
        : pending
          ? 'RUNNING'
          : 'COMPLETED',
      items: rows.map(
        ({
          paymentId,
          orderRef,
          status,
          recovered,
          reviewReason,
          failureId,
        }) => ({
          paymentId,
          failureId,
          orderRef,
          status,
          recovered,
          reviewReason,
        }),
      ),
    })
  })
  return router
}
