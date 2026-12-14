import { createHash, randomUUID } from 'node:crypto'
import express from 'express'
import { z } from 'zod'
import { ref } from '@reconplus/contracts/provider.js'
import { transaction } from './database.js'
import { ApiError } from '@reconplus/observability/index.js'
import { serviceAuth } from '@reconplus/observability/private.js'
const keySchema = z.string().regex(/^[\x21-\x7e]{1,128}$/)
/** @param {string} consumerName @param {string} actor
 * @param {(client:import('pg').PoolClient,message:import('./kafka.js').Delivery['message'] & {failureId:string},ordinal:string)=>Promise<string>} reprocess */
export function replayRoutes(consumerName, actor, reprocess) {
  const command = z.strictObject({
    reason: z
      .string()
      .trim()
      .min(3)
      .max(300)
      .regex(/^[^\p{Cc}\p{Cs}]+$/u),
    expectedConsumer: z.literal(consumerName),
  })
  // The local machine credential maps to one principal. Never accept a caller-supplied actor.

  /** @typedef {import('pg').Pool} Pool */
  /** @param {Pool} db @param {string} id @param {string} key @param {string} reason @param {string} etag */
  async function replay(db, id, key, reason, etag) {
    const hash = createHash('sha256').update(key).digest('hex')
    return transaction(db, async (client) => {
      const {
        rows: [row],
      } = await client.query(
        'SELECT * FROM app.failed_deliveries WHERE id=$1 AND consumer=$2 FOR UPDATE',
        [id, consumerName],
      )
      if (!row) throw new ApiError('NOT_FOUND')
      const {
        rows: [saved],
      } = await client.query(
        'SELECT id,reason,result FROM app.replay_requests WHERE failure_id=$1 AND actor=$2 AND key_hash=$3',
        [id, actor, hash],
      )
      if (saved) {
        if (saved.reason !== reason) throw new ApiError('IDEMPOTENCY_CONFLICT')
        return {
          replayId: saved.id,
          target: consumerName,
          result: saved.result,
        }
      }
      if (row.status === 'RETRY') throw new ApiError('CONFLICT')
      if (etag !== '"' + row.status + '"') throw new ApiError('STALE')
      if (row.payment_id)
        await client.query(
          'SELECT pg_advisory_xact_lock(hashtextextended($1,0))',
          [row.payment_id],
        )
      const replayId = randomUUID()
      const outcome =
        row.status === 'RESOLVED'
          ? 'ALREADY_PROCESSED'
          : await reprocess(
              client,
              {
                key: row.message_key,
                value: row.raw_value,
                offset: row.source_offset,
                failureId: id,
              },
              row.ordinal,
            )
      await client.query(
        'INSERT INTO app.replay_requests(id,failure_id,actor,reason,key_hash,result) VALUES($1,$2,$3,$4,$5,$6)',
        [replayId, id, actor, reason, hash, outcome],
      )
      return { replayId, target: consumerName, result: outcome }
    })
  }

  /** @param {Pool} db @param {string} token @param {()=>boolean} accepting */
  return function recoveryRouter(db, token, accepting) {
    const router = express.Router()
    router.use(serviceAuth(token, accepting))
    router.use(express.json({ limit: '2kb' }))
    router.param('id', (req, res, next, id) => {
      if (!ref.safeParse(id).success) throw new ApiError('INVALID')
      next()
    })
    router.get('/:id', async (req, res) => {
      const {
        rows: [row],
      } = await db.query(
        `SELECT id,consumer,topic,partition_no AS partition,source_offset AS "offset",code,status,history,
        created_at AS "createdAt",resolved_at AS "resolvedAt"
       FROM app.failed_deliveries WHERE id=$1 AND consumer=$2`,
        [req.params.id, consumerName],
      )
      if (!row) throw new ApiError('NOT_FOUND')
      res.set('ETag', '"' + row.status + '"').json(row)
    })
    router.post('/:id/replays', async (req, res) => {
      const key = keySchema.safeParse(req.get('idempotency-key'))
      const body = command.safeParse(req.body)
      const tag = req.get('if-match')
      if (!key.success || !tag) throw new ApiError('MALFORMED')
      if (!body.success) throw new ApiError('INVALID')
      res
        .status(202)
        .json(await replay(db, req.params.id, key.data, body.data.reason, tag))
    })
    return router
  }
}
