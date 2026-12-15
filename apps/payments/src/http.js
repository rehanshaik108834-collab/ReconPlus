import express from 'express'
import { ref } from '@reconplus/contracts/provider.js'
import {
  ApiError,
  currentContext,
  requestContext,
  problemHandler,
} from '@reconplus/observability/index.js'
import {
  checkout,
  retry,
  filters,
  keySchema,
  refundInput,
} from './contracts.js'
import { authenticate, admit, listPayments, getPayment } from './store.js'
import { requestRefund, getRefund } from './refunds.js'
import { recoveryRouter } from './failures.js'
import { serviceAuth } from '@reconplus/observability/private.js'
import { captureControls, movementControls } from './controls.js'
import { insights } from './insights.js'
import { burstRouter } from './bursts.js'

/** @template T @param {import('zod').ZodType<T>} schema @param {unknown} input */
function parse(schema, input) {
  const result = schema.safeParse(input)
  if (!result.success) throw new ApiError('INVALID')
  return result.data
}

/** @param {{db:import('pg').Pool,log:import('pino').Logger,life:ReturnType<typeof import('@reconplus/observability/lifecycle.js').lifecycle>,recoveryToken:string,controlToken:string,movementToken?:string,insightToken?:string,burstToken?:string}} deps */
export function createApp({
  db,
  log,
  life,
  recoveryToken,
  controlToken,
  movementToken,
  insightToken,
  burstToken,
}) {
  const app = express().disable('x-powered-by')
  app.use(requestContext(log))
  life.mount(app)
  if (burstToken)
    app.use(
      '/internal/v1/bursts',
      serviceAuth(burstToken, life.accepting),
      burstRouter(db),
    )
  if (insightToken)
    app.use(
      '/internal/v1/insights',
      serviceAuth(insightToken, life.accepting),
      insights(db),
    )
  if (movementToken)
    app.get(
      '/internal/v1/movement-controls',
      serviceAuth(movementToken, life.accepting),
      movementControls(db),
    )
  app.get(
    '/internal/v1/capture-controls',
    serviceAuth(controlToken, life.accepting),
    captureControls(db),
  )
  app.use(
    '/internal/v1/failures',
    recoveryRouter(db, recoveryToken, life.accepting),
  )
  const router = express.Router()
  router.use(async (req, res, next) => {
    res.set('Cache-Control', 'no-store')
    if (!life.accepting()) throw new ApiError('UNAVAILABLE')
    const merchant = await authenticate(
      db,
      req.get('authorization'),
      req.method === 'POST' && /^\/payments\/?$/i.test(req.path),
    )
    res.locals.merchant = merchant.id
    res.locals.policies = merchant.policies
    next()
  })
  router.use(express.json({ limit: '8kb' }))
  router.post(['/payments', '/orders/:id/attempts'], async (req, res) => {
    const key = keySchema.safeParse(req.get('Idempotency-Key'))
    if (!key.success) throw new ApiError('MALFORMED')
    const input = req.params.id
      ? { ...parse(retry, req.body), orderId: parse(ref, req.params.id) }
      : parse(checkout, req.body)
    const response = await admit(
      db,
      {
        merchant: res.locals.merchant,
        key: key.data,
        correlationId: String(currentContext()?.correlationId),
      },
      input,
      res.locals.policies,
    )
    res.status(202).location(response.statusUrl).json(response)
  })
  router.post('/payments/:id/refunds', async (req, res) => {
    const key = keySchema.safeParse(req.get('Idempotency-Key'))
    if (!key.success) throw new ApiError('MALFORMED')
    const response = await requestRefund(
      db,
      {
        etag: req.get('if-match'),
        merchant: res.locals.merchant,
        key: key.data,
        correlationId: String(currentContext()?.correlationId),
      },
      parse(ref, req.params.id),
      parse(refundInput, req.body),
    )
    res.status(202).location(response.statusUrl).json(response)
  })
  router.get('/refunds/:id', async (req, res) => {
    res.json(
      await getRefund(db, res.locals.merchant, parse(ref, req.params.id)),
    )
  })
  router.get('/payments', async (req, res) => {
    res.json(
      await listPayments(db, res.locals.merchant, parse(filters, req.query)),
    )
  })
  router.get('/payments/:id', async (req, res) => {
    const payment = await getPayment(
      db,
      res.locals.merchant,
      parse(ref, req.params.id),
    )
    res
      .set('ETag', '"' + payment.version + '-' + payment.refundSequence + '"')
      .json(payment)
  })
  app.use('/api/v1', router)
  app.use(() => {
    throw new ApiError('NOT_FOUND')
  })
  /** @type {import('express').ErrorRequestHandler} */
  const errors = (error, req, res, next) => {
    if (
      // pg-pool does not assign SQLSTATEs to its acquisition timeouts.
      error?.message === 'timeout exceeded when trying to connect' ||
      error?.message === 'Connection terminated due to connection timeout' ||
      [
        '55P03',
        '53300',
        '40001',
        '40P01',
        'ECONNREFUSED',
        'ECONNRESET',
        '57P01',
        '57014',
      ].includes(error?.code)
    ) {
      log.warn(
        { component: 'database', code: error.code ?? 'POOL_TIMEOUT' },
        'payment database unavailable',
      )
      res.set('Retry-After', '1')
      return next(new ApiError('UNAVAILABLE'))
    }
    if (error?.code === 'RP001')
      return next(new ApiError('IDEMPOTENCY_CONFLICT'))
    if (error?.code === '23505') return next(new ApiError('CONFLICT'))
    next(error)
  }
  app.use(errors, problemHandler)
  return app
}
