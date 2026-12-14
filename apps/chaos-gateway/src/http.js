import express from 'express'
import { generate, artifact, payoutInput } from './payouts.js'
import { timingSafeEqual } from 'node:crypto'
import {
  ApiError,
  requestContext,
  problemHandler,
} from '@reconplus/observability/index.js'
import {
  charge,
  refund,
  commandKey,
  scenario,
  advance,
  reference,
} from './contracts.js'
import { executeOnce, lookup, command } from './store.js'

/** @param {string} key @returns {import('express').RequestHandler} */
function authorize(key) {
  const expected = Buffer.from('Bearer ' + key)
  return (req, res, next) => {
    const supplied = Buffer.from(req.get('authorization') ?? '')
    if (
      supplied.length !== expected.length ||
      !timingSafeEqual(supplied, expected)
    )
      throw new ApiError('UNAUTHORIZED')
    next()
  }
}

/** @param {import('express').Request} req */
function key(req) {
  const parsed = commandKey.safeParse(req.get('Idempotency-Key'))
  if (!parsed.success) throw new ApiError('MALFORMED')
  return parsed.data
}

/** @param {{db:import('pg').Pool,log:import('pino').Logger,life:ReturnType<typeof import('@reconplus/observability/lifecycle.js').lifecycle>,clientToken:string,adminToken:string}} deps */
export function createApp({ db, log, life, clientToken, adminToken }) {
  const app = express().disable('x-powered-by')
  app.use(requestContext(log))
  life.mount(app)
  app.use((req, res, next) => {
    if (!life.accepting()) throw new ApiError('UNAVAILABLE')
    res.set('Cache-Control', 'no-store')
    next()
  })
  app.use('/internal/v1', authorize(clientToken))
  app.use('/api/v1/chaos', authorize(adminToken))
  app.get('/api/v1/chaos/scenarios/:id', async (req, res) => {
    const id = reference.safeParse(req.params.id)
    if (!id.success) throw new ApiError('INVALID')
    const {
      rows: [row],
    } = await db.query('SELECT id FROM app.scenarios WHERE id=$1', [id.data])
    if (!row) throw new ApiError('NOT_FOUND')
    res.json({ scenarioId: row.id })
  })
  app.post(
    '/api/v1/chaos/payouts',
    express.json({ limit: '8mb', inflate: false }),
    async (req, res) => {
      const parsed = payoutInput.safeParse(req.body)
      if (!parsed.success) throw new ApiError('INVALID')
      try {
        res.status(202).json(await generate(db, key(req), parsed.data))
      } catch (error) {
        if (error instanceof Error && 'code' in error && error.code === '23505')
          throw new ApiError('CONFLICT')
        throw error
      }
    },
  )
  app.get('/api/v1/chaos/payouts/:id/:source', async (req, res) => {
    const id = reference.safeParse(req.params.id)
    if (!id.success || !['provider', 'bank'].includes(req.params.source))
      throw new ApiError('INVALID')
    res.json(await artifact(db, id.data, req.params.source))
  })
  app.use(express.json({ limit: '8kb', inflate: false }))
  for (const [path, schema] of Object.entries({
    charges: charge,
    refunds: refund,
  }))
    app.post('/internal/v1/' + path, async (req, res) => {
      const parsed = schema.safeParse(req.body)
      if (!parsed.success) throw new ApiError('INVALID')
      if (key(req) !== parsed.data.requestRef)
        throw new ApiError('IDEMPOTENCY_CONFLICT')
      res.json(await executeOnce(db, parsed.data))
    })
  app.get('/internal/v1/operations/:requestRef', async (req, res) => {
    const ref = reference.safeParse(req.params.requestRef)
    if (!ref.success) throw new ApiError('INVALID')
    const result = await lookup(db, ref.data)
    if (!result) throw new ApiError('NOT_FOUND')
    res.json(result)
  })
  for (const [route, schema] of Object.entries({
    scenarios: scenario,
    clock: advance,
  })) {
    app.post('/api/v1/chaos/' + route, async (req, res) => {
      const parsed = schema.safeParse(req.body)
      if (!parsed.success) throw new ApiError('INVALID')
      res.status(202).json(await command(db, key(req), parsed.data))
    })
  }
  app.use(() => {
    throw new ApiError('NOT_FOUND')
  })
  app.use(problemHandler)
  return app
}
