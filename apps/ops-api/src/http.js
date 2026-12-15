import express from 'express'
import { fileURLToPath } from 'node:url'
import { z } from 'zod'
import {
  ApiError,
  problemHandler,
  requestContext,
} from '@reconplus/observability/index.js'
import { authenticate, audit, login, logout, permit } from './auth.js'
import { command } from './commands.js'
import { failures, target, history } from './failures.js'
import { forward } from './upstream.js'
import { overview, payment } from './views.js'

/** @typedef {import('express').Request} Request */
/** @typedef {import('express').Response} Response */
/** @typedef {import('express').RequestHandler} Handler */
/** @param {Request} req @param {string[]} names */
function pick(req, names) {
  return Object.fromEntries(
    names.flatMap((name) => {
      const value = req.get(name)
      return value ? [[name, value]] : []
    }),
  )
}
/** @param {Request} req */
function suffix(req) {
  const pos = req.url.indexOf('?')
  return pos < 0 ? '' : req.url.slice(pos)
}
/** @param {string} limit */
function json(limit) {
  return express.json({ limit, inflate: false })
}
/** @param {number} limit */
function raw(limit) {
  return express.raw({ limit, inflate: false, type: () => true })
}
/** @param {number} max @returns {Handler} */
function concurrent(max) {
  let running = 0
  return (req, res, next) => {
    if (running >= max) throw new ApiError('THROTTLED')
    running++
    res.once('close', () => {
      running--
    })
    next()
  }
}
/** @param {{db:import('pg').Pool,log:import('pino').Logger,life:ReturnType<typeof import('@reconplus/observability/lifecycle.js').lifecycle>,origin:URL,send:import('./upstream.js').Send,demo:boolean}} deps */
export function createApp({ db, log, life, origin, send, demo }) {
  const app = express()
    .disable('x-powered-by')
    .disable('etag')
    .enable('case sensitive routing')
  app.use(requestContext(log))
  life.mount(app)
  const api = express.Router({ caseSensitive: true, strict: true })
  api.use((req, res, next) => {
    res.set({
      'Cache-Control': 'no-store',
      'X-Content-Type-Options': 'nosniff',
      'Content-Security-Policy': "default-src 'none'; frame-ancestors 'none'",
    })
    if (!life.accepting()) throw new ApiError('UNAVAILABLE')
    if (req.path.includes('%') || req.url.length > 4096)
      throw new ApiError('INVALID')
    next()
  }, concurrent(100))
  api.param('id', (req, res, next, id) => {
    if (!z.uuid().safeParse(id).success) throw new ApiError('INVALID')
    req.params.id = id.toLowerCase()
    next()
  })
  // Merchant and signed webhook routes do not use browser credentials.
  api.post(
    ['/webhooks/MOCK_RAZORPAY', '/webhooks/MOCK_STRIPE'],
    raw(16384),
    async (req, res) => {
      if (!req.body) throw new ApiError('MALFORMED')
      forward(
        res,
        await send({
          service: 'intake',
          path: '/api/v1' + req.path,
          bytes: req.body,
          headers: pick(req, [
            'content-type',
            'x-key-id',
            'x-timestamp',
            'x-signature',
          ]),
        }),
      )
    },
  )
  /** @param {Request} req @param {Response} res */
  const merchant = async (req, res) => {
    if (req.method === 'POST' && !req.body) throw new ApiError('MALFORMED')
    forward(
      res,
      await send({
        service: 'payments',
        path: '/api/v1' + req.path + suffix(req),
        bytes: req.body,
        headers: pick(
          req,
          req.method === 'POST'
            ? ['authorization', 'idempotency-key', 'if-match', 'content-type']
            : ['authorization'],
        ),
      }),
    )
  }
  /** @type {Handler} */
  const withBearer = (req, res, next) =>
    req.get('authorization') !== undefined ? next() : next('route')
  api.post(['/payments', '/orders/:id/attempts'], raw(8192), merchant)
  api.post('/payments/:id/refunds', withBearer, raw(8192), merchant)
  api.get(['/payments', '/payments/:id', '/refunds/:id'], withBearer, merchant)
  api.use((req, res, next) => {
    res.locals.action = 'access'
    res.locals.target = 'api'
    next()
  })
  api.post(
    '/sessions',
    (req, res, next) => {
      res.locals.action = 'login'
      res.locals.target = 'session'
      next()
    },
    json('2kb'),
    login(db, origin),
  )
  api.use(authenticate(db, origin))
  api.get('/sessions/current', (req, res) => {
    res.json({ user: res.locals.user, csrfToken: res.locals.csrfToken })
  })
  api.delete('/sessions/current', logout(db, origin))
  /** @param {Parameters<typeof permit>[1]} permission @param {string} name @returns {Handler} */
  function allow(permission, name) {
    return (req, res, next) => {
      res.locals.action = name
      res.locals.target = req.params.id ?? req.path
      permit(res.locals.user, permission)
      next()
    }
  }
  /** @param {string} service @param {string} token @returns {Handler} */
  function read(service, token) {
    return async (req, res) =>
      forward(
        res,
        await send({
          service,
          token,
          path: '/api/v1' + req.path + suffix(req),
        }),
      )
  }
  /** @param {string} service @param {string} token @param {boolean} [conditional] @returns {Handler} */
  function write(service, token, conditional = false) {
    return async (req, res) => {
      const { user, action, target } = res.locals
      forward(
        res,
        await command(db, send, req, {
          actor: user.id,
          action,
          target,
          conditional,
          call: { service, token, path: '/api/v1' + req.path },
        }),
      )
    }
  }
  const view = allow('read', 'read')
  api.get('/overview', view, async (req, res) => {
    res.json(await overview(send, req.query))
  })
  api.get(
    ['/payments', '/refunds/:id'],
    view,
    read('payments', 'merchant_token'),
  )
  api.get(
    ['/payments/:id', '/payments/:id/timeline'],
    view,
    async (req, res) => {
      forward(
        res,
        await payment(
          send,
          String(req.params.id),
          req.query,
          req.path.endsWith('/timeline'),
        ),
      )
    },
  )
  api.get(
    [
      '/imports/:id',
      '/reconciliation/runs',
      '/reconciliation/runs/:id',
      '/payouts/:id',
      '/exceptions',
      '/exceptions/:id',
    ],
    view,
    read('recon', 'recon_reader'),
  )
  api.get(
    [
      '/ledger/accounts',
      '/ledger/trial-balance',
      '/ledger/journals',
      '/ledger/controls',
    ],
    allow('finance', 'ledger'),
    read('ledger', 'ledger_reader'),
  )
  api.post(
    '/payments/:id/refunds',
    allow('finance', 'refund'),
    json('8kb'),
    write('payments', 'merchant_token', true),
  )
  api.post(
    '/imports',
    allow('reconcile', 'import'),
    concurrent(2),
    raw(10 * 1024 * 1024 + 16384),
    write('recon', 'recon_finance'),
  )
  api.post(
    '/reconciliation/runs',
    allow('reconcile', 'run'),
    json('128kb'),
    write('recon', 'recon_finance'),
  )
  api.post(
    '/exceptions/:id/actions',
    allow('reconcile', 'case'),
    json('128kb'),
    async (req, res, next) => {
      const risk = req.body?.action === 'acceptRisk'
      if (risk) {
        res.locals.action = 'acceptRisk'
        permit(res.locals.user, 'finance')
      }
      await write('recon', risk ? 'recon_finance' : 'recon_operator', true)(
        req,
        res,
        next,
      )
    },
  )
  api.get('/failures', view, async (req, res) => {
    res.json(await failures(db, req.query))
  })
  api.get('/failures/:id', view, async (req, res) => {
    const { service, token, path } = await target(db, req.params.id)
    const reply = await send({ service, token, path })
    if (reply.body.status === 'RESOLVED')
      await db.query(
        "UPDATE app.failed_deliveries SET status='RESOLVED' WHERE id=$1",
        [req.params.id],
      )
    forward(res, reply)
  })
  api.post(
    '/failures/:id/replays',
    allow('administer', 'replay'),
    json('2kb'),
    async (req, res) => {
      const id = req.params.id
      const { service, token, path, group } = await target(db, id)
      if (req.body?.expectedConsumer !== group) throw new ApiError('INVALID')
      forward(
        res,
        await command(db, send, req, {
          actor: res.locals.user.id,
          action: 'replay',
          target: id,
          conditional: true,
          replayId: id,
          call: { service, token, path: path + '/replays' },
        }),
      )
    },
  )
  api.get('/audit', allow('administer', 'audit'), async (req, res) => {
    res.json(await history(db, req.query))
  })
  if (demo) {
    const admin = allow('administer', 'chaos')
    api.post(
      '/chaos/bursts',
      allow('administer', 'burst'),
      concurrent(2),
      json('2kb'),
      async (req, res) => {
        const scenarioId = z.uuid().safeParse(req.body?.scenarioId)
        if (!scenarioId.success) throw new ApiError('INVALID')
        const scenario = await send({
          service: 'gateway',
          token: 'gateway_admin',
          path: '/api/v1/chaos/scenarios/' + scenarioId.data,
        })
        if (scenario.status !== 200) return forward(res, scenario)
        forward(
          res,
          await command(db, send, req, {
            actor: res.locals.user.id,
            action: 'burst',
            target: '/chaos/bursts',
            call: {
              service: 'payments',
              token: 'demo_bursts',
              path: '/internal/v1/bursts',
            },
          }),
        )
      },
    )
    api.post(
      ['/chaos/scenarios', '/chaos/clock'],
      admin,
      json('8kb'),
      write('gateway', 'gateway_admin'),
    )
    api.post(
      '/chaos/payouts',
      admin,
      concurrent(2),
      json('8mb'),
      write('gateway', 'gateway_admin'),
    )
    api.get(
      ['/chaos/payouts/:id/provider', '/chaos/payouts/:id/bank'],
      admin,
      read('gateway', 'gateway_admin'),
    )
    api.get('/jobs/:id', view, async (req, res) => {
      const {
        rows: [row],
      } = await db.query(
        'SELECT action,response FROM app.commands WHERE job_id=$1',
        [req.params.id],
      )
      if (!row) throw new ApiError('NOT_FOUND')
      if (row.action === 'burst') {
        permit(res.locals.user, 'administer')
        return forward(
          res,
          await send({
            service: 'payments',
            token: 'demo_bursts',
            path: '/internal/v1/bursts/' + req.params.id,
          }),
        )
      }
      res.json(row.response.body)
    })
  }
  app.use('/api/v1', api)
  const root = fileURLToPath(new URL('../../console/dist/', import.meta.url))
  app.use(
    '/assets',
    express.static(root + 'assets', { immutable: true, maxAge: '1y' }),
  )
  app.get(
    /^\/(?:(?:overview|payments|ledger|reconciliation|exceptions|failures|audit|chaos)(?:\/[\w-]+)*)?$/,
    (req, res, next) => {
      res.set({
        'Cache-Control': 'no-cache',
        'X-Content-Type-Options': 'nosniff',
        'Referrer-Policy': 'no-referrer',
        'Content-Security-Policy':
          "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; object-src 'none'; base-uri 'none'; frame-ancestors 'none'; form-action 'self'",
      })
      res.sendFile('index.html', { root }, (err) => {
        if (err) next(new ApiError('NOT_FOUND'))
      })
    },
  )
  app.use(() => {
    throw new ApiError('NOT_FOUND')
  })
  /** @type {import('express').ErrorRequestHandler} */
  const errors = async (err, req, res, next) => {
    if (err?.status === 415 || err?.type === 'entity.parse.failed')
      err = new ApiError('MALFORMED')
    if (err?.type === 'entity.too.large') err = new ApiError('TOO_LARGE')
    if (!(err instanceof ApiError)) {
      log.error('operations request failed')
      err = new ApiError('UNAVAILABLE')
    }
    if (err.code === 'THROTTLED') res.set('Retry-After', '60')
    if (err.code === 'UNAVAILABLE') res.set('Retry-After', '1')
    if (res.locals.action) {
      try {
        await audit(
          db,
          res.locals.user?.id ?? null,
          res.locals.action,
          res.locals.target,
          err.code,
        )
      } catch {
        return next(new ApiError('UNAVAILABLE'))
      }
    }
    next(err)
  }
  app.use(errors, problemHandler)
  return app
}
