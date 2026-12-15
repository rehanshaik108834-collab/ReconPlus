import express from 'express'
import { z } from 'zod'
import { webhook } from '@reconplus/contracts/webhooks.js'
import { gateway } from '@reconplus/contracts/provider.js'
import { verify } from '@reconplus/contracts/signatures.js'
import { serviceAuth } from '@reconplus/observability/private.js'
import { openapi } from '@reconplus/contracts/http.js'
import {
  ApiError,
  requestContext,
  problemHandler,
  currentContext,
} from '@reconplus/observability/index.js'

const json = (/** @type {z.ZodType} */ schema) => ({
  'application/json': { schema: z.toJSONSchema(schema, { io: 'input' }) },
})
export const webhookSpec = {
  ...openapi,
  info: { title: 'ReconPlus webhook intake', version: '1.0.0' },
  paths: {
    ...openapi.paths,
    '/api/v1/webhooks/{gateway}': {
      post: {
        operationId: 'receiveCallback',
        parameters: [
          {
            in: 'path',
            name: 'gateway',
            required: true,
            schema: z.toJSONSchema(gateway),
          },
          ...['x-key-id', 'x-signature', 'x-timestamp'].map((name) => ({
            name,
            in: 'header',
            required: true,
            schema: { type: 'string' },
          })),
        ],
        requestBody: { required: true, content: json(webhook) },
        responses: {
          200: {
            description: 'Durable receipt',
            content: json(z.object({ receiptId: z.uuid() })),
          },
          default: { $ref: '#/components/responses/Problem' },
        },
      },
    },
  },
}
/** @typedef {Parameters<typeof import('./receipts.js').archive>[1]} Evidence */
/** @typedef {ReadonlyMap<string,ReadonlyMap<string,Buffer>>} Keyring */
/** @param {{log:import('pino').Logger,life:ReturnType<typeof import('@reconplus/observability/lifecycle.js').lifecycle>,keys:Keyring,save:(input:Evidence)=>Promise<{receiptId:string,conflict:boolean}>,insights?:{token:string,db:import('pg').Pool}}} deps */
export function createApp({ log, life, keys, save, insights }) {
  const app = express().disable('x-powered-by')
  app.use(requestContext(log))
  life.mount(app)
  if (insights)
    app.get(
      '/internal/v1/insights',
      serviceAuth(insights.token, life.accepting),
      async (req, res) => {
        const { rows } = await insights.db.query(`SELECT now() AS "asOf",
    (SELECT coalesce(sum(duplicates),0)::text FROM app.receipt_replays) AS duplicates,
    (SELECT count(*) FROM app.delivery_conflicts) AS conflicts`)
        res.json(rows[0])
      },
    )
  app.post(
    '/api/v1/webhooks/:gateway',
    express.raw({ type: 'application/json', limit: 16384, inflate: false }),
    async (req, res) => {
      if (!life.accepting()) throw new ApiError('UNAVAILABLE')
      const body = req.body
      if (!Buffer.isBuffer(body) || !body.length)
        throw new ApiError('MALFORMED')
      const timestamp = req.get('x-timestamp') ?? '',
        keyId = req.get('x-key-id') ?? '',
        signature = req.get('x-signature') ?? ''
      const ring = keys.get(req.params.gateway)
      if (!ring || !verify(body, { timestamp, keyId, signature }, ring))
        throw new ApiError('UNAUTHORIZED')
      let decoded
      try {
        decoded = JSON.parse(
          new TextDecoder('utf8', { fatal: true }).decode(body),
        )
      } catch {
        throw new ApiError('MALFORMED')
      }
      const result = webhook.safeParse(decoded)
      if (!result.success || result.data.gateway !== req.params.gateway)
        throw new ApiError('INVALID')
      const context = currentContext()
      if (!context) throw new ApiError('INTERNAL')
      let receipt
      try {
        receipt = await save({
          payload: result.data,
          body,
          keyId,
          timestamp,
          correlationId: context.correlationId,
        })
      } catch {
        log.error(
          { eventId: result.data.eventId },
          'receipt commit unavailable',
        )
        res.set('Retry-After', '1')
        throw new ApiError('UNAVAILABLE')
      }
      if (receipt.conflict) {
        log.error(
          { eventId: result.data.eventId, code: 'EVENT_ID_REUSED' },
          'conflicting signed callback',
        )
        throw new ApiError('CONFLICT')
      }
      res.json({ receiptId: receipt.receiptId })
    },
  )
  app.use(() => {
    throw new ApiError('NOT_FOUND')
  })
  /** @type {import('express').ErrorRequestHandler} */
  const unsupported = (err, req, res, next) =>
    next(err?.type === 'encoding.unsupported' ? new ApiError('MALFORMED') : err)
  app.use(unsupported, problemHandler)
  return app
}
