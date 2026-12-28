import { waitingRoom } from './resilience.mjs'
import { trustedRequest } from './boundary.mjs'
import { experiments } from './experiments.mjs'
import { catalog, purchase } from './catalog.mjs'
import { limits, throttle } from './limits.mjs'
import { guestActions } from './actions.mjs'
import express from 'express'
import { randomBytes } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'

const token = () => randomBytes(32).toString('hex')
const idleLimit = 10 * 60 * 1000
const lifetime = 20 * 60 * 1000

const current = '/api/v1/sessions/current'
const uuid = '[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}'
const allowed = new RegExp(
  '^/api/v1/(?:overview|payments(?:/' +
    uuid +
    '(?:/timeline)?)?|refunds/' +
    uuid +
    '|reconciliation/runs(?:/' +
    uuid +
    ')?|(?:imports|payouts)/' +
    uuid +
    '|(?:exceptions|failures)(?:/' +
    uuid +
    ')?)$',
)
function cookie(req, name) {
  const values = (req.get('cookie') ?? '')
    .split(';')
    .map((s) => s.trim())
    .filter((s) => s.startsWith(name + '='))
  return values.length === 1 ? values[0].slice(name.length + 1) : null
}
export function gateway(
  slot,
  origin,
  html,
  now = () => Date.now(),
  meter = () => 'open',
) {
  const secure = origin.startsWith('https://')
  if (
    new URL(origin).origin !== origin ||
    (!secure && !origin.startsWith('http://127.0.0.1:'))
  )
    throw Error('Sandbox requires HTTPS or local preview')
  const name = secure ? '__Host-rp_guest' : 'rp_guest'
  const options = {
    httpOnly: true,
    sameSite: 'strict',
    secure,
    path: secure ? '/' : '/api/v1',
  }
  const app = express().disable('x-powered-by').disable('etag')
  const dist = resolve('apps/console/dist')
  const page = (
    html ?? readFileSync(resolve(dist, 'index.html'), 'utf8')
  ).replace('<html ', '<html data-guest="true" ')
  const command = new RegExp(
    '^/api/v1/guest/payments(?:/(' + uuid + ')/refund)?$',
  )
  const quota = limits(now)
  const room = waitingRoom(now)
  const ticket = secure ? '__Host-rp_wait' : 'rp_wait'
  function status() {
    const phase = meter()
    const closed =
      phase === 'closed' ||
      ['blocked', 'closed', 'stopping'].includes(slot.state)
    const admitting =
      !closed &&
      phase !== 'drain' &&
      ['checking', 'occupied', 'ready', 'preparing', 'seeding'].includes(
        slot.state,
      )
    if (!admitting) room.clear()
    return {
      phase,
      state: slot.state,
      closed,
      admitting,
      ready: admitting && slot.state === 'ready' && !visit && !room.size,
      waiting: room.size,
      reads,
    }
  }
  let reads = 0
  let visit
  function retire() {
    const old = visit
    if (!old) return
    visit = undefined
    clearTimeout(old.timer)
    old.cancel.abort()
    if (slot.owns(old.lease))
      void slot
        .release(old.lease)
        .catch(() =>
          console.error('Sandbox replacement failed. Restart the supervisor.'),
        )
  }
  async function replace(old, next) {
    try {
      await slot.release(old.lease)
      if (!valid(next)) return
      const lease = await slot.claim()
      if (!lease) throw Error('Replacement unavailable')
      if (!valid(next)) {
        await slot.release(lease)
        return
      }
      next.lease = lease
      const upstream = await slot.viewer(lease)
      if (!valid(next)) return
      next.upstream = upstream
      next.actions = guestActions(
        (...args) => slot.merchant(lease, next.cancel.signal, ...args),
        old.actions.remaining(),
      )
      next.session.resetting = false
    } catch {
      if (visit === next) retire()
      console.error('Sandbox reset failed. Check the supervisor.')
    }
  }
  function reset(v, res) {
    const next = {
      lease: null,
      token: token(),
      cancel: new AbortController(),
      experimentKeys: v.experimentKeys,
      endsAt: v.endsAt,
      submitting: 0,
      session: {
        ...v.session,
        user: { ...v.session.user, id: token() },
        csrfToken: token(),
        resetting: true,
        resetUsed: true,
      },
    }
    visit = next
    clearTimeout(v.timer)
    v.cancel.abort()
    touch(next)
    void replace(v, next)
    return res
      .cookie(name, next.token, {
        ...options,
        maxAge: Math.max(1, next.endsAt - now()),
      })
      .status(202)
      .json(describe(next))
  }
  function schedule(v) {
    clearTimeout(v.timer)
    v.timer = setTimeout(
      () => {
        if (visit !== v) return
        if (now() >= v.deadline) retire()
        else schedule(v)
      },
      Math.max(1, v.deadline - now()),
    ).unref()
  }
  function touch(v) {
    v.deadline = Math.min(v.endsAt, now() + idleLimit)
    schedule(v)
  }
  function describe(v) {
    const warning =
      v.deadline - now() > 60000
        ? null
        : v.deadline === v.endsAt
          ? 'absolute'
          : 'idle'
    return { ...v.session, warning }
  }
  function valid(v) {
    if (v && visit === v && now() >= v.deadline) retire()
    return !!v && visit === v && (v.session.resetting || slot.owns(v.lease))
  }
  app.use((req, res, next) => {
    res.set({
      'Cache-Control': 'no-store',
      'Referrer-Policy': 'no-referrer',
      'X-Content-Type-Options': 'nosniff',
      'Content-Security-Policy':
        "default-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; frame-ancestors 'none'; object-src 'none'; base-uri 'none'; form-action 'self'",
    })
    if (!trustedRequest(req, origin)) return res.sendStatus(403)
    next()
  })
  app.use(
    '/assets',
    express.static(resolve(dist, 'assets'), { index: false, redirect: false }),
  )
  app.get(
    /^\/(?:(?:overview|store|journey|experiments|payments|reconciliation|exceptions|failures)(?:\/[\w-]+)*)?$/,
    (_req, res) => res.type('html').send(page),
  )
  app.use(async (req, res) => {
    const health = status()
    if (health.closed) return res.sendStatus(req.url === current ? 401 : 503)
    const v = valid(visit) && cookie(req, name) === visit.token ? visit : null
    const entering = req.method === 'POST' && req.url === '/api/v1/guest'
    let wait = 0
    if (entering) wait = quota.entry()
    else if (!v) wait = quota.anonymous()
    else if (req.method === 'GET')
      wait = req.url === current ? quota.session() : quota.reads()
    else if (req.url !== current || req.method !== 'DELETE')
      wait = quota.changes()
    if (wait) return throttle(res, wait)
    if (entering) {
      if (req.get('x-reconplus-guest') !== 'enter') return res.sendStatus(403)
      if (v) return res.sendStatus(204)
      const id = cookie(req, ticket)
      const mode = req.get('x-reconplus-queue')
      if (mode === 'leave') {
        room.leave(id)
        return res.clearCookie(ticket, options).sendStatus(204)
      }
      if (!health.admitting) return res.sendStatus(503)
      if (mode !== 'join' && room.size) return res.sendStatus(409)
      if (mode === 'join') {
        const turn = room.turn(id, slot.state === 'ready' && !visit)
        if (turn) {
          if (turn.full) return throttle(res, 60)

          return res
            .cookie(ticket, turn.id, { ...options, maxAge: 60000 })
            .set('Retry-After', '20')
            .status(202)
            .json({ position: turn.position })
        }
      }
      if (visit?.session.resetting) return res.sendStatus(409)
      if (slot.state === 'ready') {
        const retry = quota.visits()
        if (retry) return throttle(res, retry)
      }
      const lease = await slot.claim()
      if (!lease) return res.sendStatus(slot.state === 'occupied' ? 409 : 503)
      try {
        const upstream = await slot.viewer(lease)
        if (res.destroyed || !slot.owns(lease) || !status().admitting)
          throw Error('Admission interrupted')
        room.leave(cookie(req, ticket))
        if (cookie(req, ticket)) res.clearCookie(ticket, options)
        const id = token()
        const cancel = new AbortController()
        visit = {
          actions: guestActions((...args) =>
            slot.merchant(lease, cancel.signal, ...args),
          ),
          lease,
          token: id,
          upstream,
          cancel,
          experimentKeys: new Set(),
          endsAt: now() + lifetime,
          submitting: 0,
          session: {
            demoRole: 'guided',
            user: { id: token(), username: 'Guest', roles: ['viewer'] },
            csrfToken: token(),
          },
        }
        touch(visit)
        return res
          .cookie(name, id, { ...options, maxAge: lifetime })
          .sendStatus(204)
      } catch (error) {
        if (slot.owns(lease))
          void slot
            .release(lease)
            .catch(() => console.error('Failed to discard sandbox'))
        throw error
      }
    }
    if (!v) return res.sendStatus(401)
    if (v.session.resetting && req.url !== current) return res.sendStatus(409)
    const resetting = req.url === '/api/v1/guest/reset'
    const change =
      /^\/api\/v1\/guest\/role\/(guided|viewer|operations|finance)$/.exec(
        req.url,
      )
    const activity = req.url === '/api/v1/guest/activity'
    if (req.method === 'POST' && (change || activity || resetting)) {
      if (req.get('x-csrf-token') !== v.session.csrfToken)
        return res.sendStatus(403)
      if (
        req.get('transfer-encoding') ||
        Number(req.get('content-length') ?? 0) !== 0
      )
        return res.sendStatus(400)
      if (activity) {
        touch(v)
        return res.sendStatus(204)
      }
      if (v.submitting) return res.sendStatus(409)
      if (resetting)
        return v.session.resetUsed ? res.sendStatus(429) : reset(v, res)
      touch(v)
      v.session = { ...v.session, demoRole: change[1], csrfToken: token() }
      return res.json(describe(v))
    }
    const session = v.session
    const create = ['guided', 'operations'].includes(session.demoRole)
    const refund = ['guided', 'finance'].includes(session.demoRole)
    if (req.method === 'GET' && req.url === '/api/v1/guest/store')
      return res.json({
        catalog,
        receipts: v.actions.receipts(),
        remaining: v.actions.remaining(),
        canPay: create,
      })
    const guide =
      /^\/api\/v1\/guest\/journey(?:\/(checkout|refund|settle|correct|verify))?$/.exec(
        req.url,
      )
    if (guide) {
      const action = guide[1]
      const expires = v.endsAt - now() < 120000
      if (!action && req.method === 'GET') {
        v.guide ??= slot.journey(v.lease, v.cancel.signal)
        return res.json({ ...v.guide.read(), expires })
      }
      if (
        !action ||
        req.method !== 'POST' ||
        req.get('x-csrf-token') !== session.csrfToken ||
        !(action === 'checkout' ? create : refund)
      )
        return res.sendStatus(403)
      if (
        req.get('transfer-encoding') ||
        Number(req.get('content-length') ?? 0) !== 0
      )
        return res.sendStatus(400)
      v.guide ??= slot.journey(v.lease, v.cancel.signal)
      const currentStep = v.guide.read()
      if (
        expires &&
        action === 'checkout' &&
        currentStep.step === 'checkout' &&
        !currentStep.orderRef
      )
        return res.sendStatus(409)
      touch(v)
      return res.status(v.guide.start(action)).json({})
    }
    const lab = req.url === '/api/v1/guest/experiments'
    if (lab)
      v.lab ??= experiments(
        slot.experiments(v.lease, v.cancel.signal),
        v.experimentKeys,
      )
    if (lab && req.method === 'GET') {
      if (reads >= 12) return throttle(res, 1)
      reads++
      try {
        const history = await v.lab.history()
        if (!valid(v)) return res.sendStatus(401)
        return res.json({ ...history, canRun: create })
      } finally {
        reads--
      }
    }
    const checkout = req.url === '/api/v1/guest/checkout'
    const action = command.exec(req.url)
    if (req.method === 'POST' && (action || checkout || lab)) {
      if (req.get('x-csrf-token') !== v.session.csrfToken)
        return res.sendStatus(403)
      if (
        req.get('content-type') !== 'application/json' ||
        (checkout || lab
          ? !(
              Number(req.get('content-length')) > 0 &&
              Number(req.get('content-length')) <= 512
            )
          : req.get('content-length') !== '2') ||
        req.get('transfer-encoding')
      )
        return res.sendStatus(400)
      if (!(action?.[1] ? refund : create)) return res.sendStatus(403)
      let raw = ''
      for await (const part of req) raw += part
      let cart
      if (checkout || lab) {
        try {
          cart = lab ? JSON.parse(raw) : purchase(JSON.parse(raw))
        } catch {
          return res.sendStatus(400)
        }
        if (!cart) return res.sendStatus(400)
      } else if (raw !== '{}') return res.sendStatus(400)
      if (!valid(v)) return res.sendStatus(401)
      if (session !== v.session) return res.sendStatus(403)
      touch(v)
      v.submitting++
      let reply
      try {
        reply = lab
          ? await v.lab.submit(req.get('idempotency-key'), cart)
          : await v.actions.submit(
              req.get('idempotency-key'),
              action?.[1],
              cart,
            )
      } finally {
        v.submitting--
      }
      if (!valid(v)) return res.sendStatus(401)
      return res.status(reply.status).json(reply.body)
    }
    if (req.url === current) {
      if (req.method === 'GET') return res.json(describe(v))
      if (
        req.method === 'DELETE' &&
        req.get('x-csrf-token') === v.session.csrfToken
      ) {
        retire()
        return res.clearCookie(name, options).sendStatus(204)
      }
    }
    if (
      req.method !== 'GET' ||
      !allowed.test(req.path) ||
      req.url.length > 2048
    )
      return res.sendStatus(403)
    const target = new URL(req.url, v.lease.origin)
    const params = target.searchParams
    if (params.has('sandboxScope')) return res.sendStatus(400)
    if (params.has('source')) {
      if (
        !['/api/v1/overview', '/api/v1/payments'].includes(req.path) ||
        params.getAll('source').length !== 1 ||
        !['preloaded', 'mine', 'simulator'].includes(params.get('source'))
      )
        return res.sendStatus(400)
      const ids = slot.seedIds(v.lease)
      if (!ids?.length) return res.sendStatus(503)
      params.set('sandboxScope', [params.get('source'), ...ids].join(','))
      params.delete('source')
    }
    if (reads >= 12) return throttle(res, 1)
    reads++
    try {
      const response = await fetch(target.href, {
        headers: { cookie: v.upstream, connection: 'close' },
        signal: AbortSignal.any([v.cancel.signal, AbortSignal.timeout(15000)]),
        redirect: 'error',
      })
      if (response.status === 401 && valid(v)) retire()
      if (!valid(v)) return res.sendStatus(401)
      const data = await response.json()
      if (!valid(v)) return res.sendStatus(401)
      if (create && response.ok && req.path === '/api/v1/payments')
        data.guestRemaining = v.actions.remaining()
      if (response.ok && req.path === '/api/v1/payments/' + data.paymentId) {
        data.guestRefund = refund && v.actions.refundable(data.paymentId)
        if (v.actions.receipts().some((r) => r.paymentId === data.paymentId))
          data.guestTrace = true
      }
      res.status(response.status).json(data)
    } finally {
      reads--
    }
  })
  app.use(function unavailable(err, req, res, next) {
    void err
    void next
    return res.headersSent ? res.destroy() : res.sendStatus(503)
  })
  return {
    app,
    status,
    close() {
      room.clear()
      if (visit) {
        clearTimeout(visit.timer)
        visit.cancel.abort()
        visit = undefined
      }
    },
  }
}
