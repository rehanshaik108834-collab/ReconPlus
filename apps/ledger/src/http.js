import express from 'express'
import {
  ApiError,
  requestContext,
  problemHandler,
} from '@reconplus/observability/index.js'
import { serviceAuth } from '@reconplus/observability/private.js'
import { recoveryRouter } from './post.js'
import { recoveryRouter as clearingRouter } from './clearing.js'
import { completeness } from './controls.js'
import {
  trialBalance,
  journals,
  journalQuery,
  cutoff,
  controls,
} from './reports.js'

/** @template T @param {import('zod').ZodType<T>} schema @param {unknown} query */
function parse(schema, query) {
  const parsed = schema.safeParse(query)
  if (!parsed.success) throw new ApiError('INVALID')
  return parsed.data
}

/** @param {{db:import('pg').Pool,log:import('pino').Logger,life:ReturnType<typeof import('@reconplus/observability/lifecycle.js').lifecycle>,readToken:string,recoveryToken:string,controlToken:string}} deps */
export function createApp({
  db,
  log,
  life,
  readToken,
  recoveryToken,
  controlToken,
}) {
  const app = express().disable('x-powered-by')
  app.use(requestContext(log))
  life.mount(app)
  app.use(
    '/internal/v1/clearing-failures',
    clearingRouter(db, recoveryToken, life.accepting),
  )
  app.use(
    '/internal/v1/failures',
    recoveryRouter(db, recoveryToken, life.accepting),
  )
  const api = express.Router()
  api.use(serviceAuth(readToken, life.accepting))
  api.get('/accounts', async (req, res) => {
    const { asOf } = parse(cutoff, req.query)
    const { accounts } = await trialBalance(db, asOf)
    res.json({ asOf, items: accounts })
  })
  api.get('/trial-balance', async (req, res) => {
    res.json(await trialBalance(db, parse(cutoff, req.query).asOf))
  })
  api.get('/journals', async (req, res) => {
    res.json(await journals(db, parse(journalQuery, req.query)))
  })
  api.get('/controls', async (req, res) => {
    res.json(await completeness(db, controlToken, parse(controls, req.query)))
  })
  app.use('/api/v1/ledger', api)
  app.use(() => {
    throw new ApiError('NOT_FOUND')
  })
  /** @type {import('express').ErrorRequestHandler} */
  const errors = (err, req, res, next) => {
    if (
      [
        'ECONNREFUSED',
        'ECONNRESET',
        '57P01',
        '57014',
        '55P03',
        '40001',
        '40P01',
      ].includes(err?.code)
    )
      err = new ApiError('UNAVAILABLE')
    if (err instanceof ApiError && err.code === 'UNAVAILABLE')
      res.set('Retry-After', '1')
    return next(err)
  }
  app.use(errors, problemHandler)
  return app
}
