import { Server } from 'socket.io'
import { socketIdentity, permit } from './auth.js'
import { hintSchema } from './hints.js'

/** @typedef {import('pg').Pool} Pool */
/** @typedef {import('zod').infer<typeof hintSchema>} Hint */
/** Socket traffic must never extend session lifetime.
 * @param {Pool} db @param {string[]} tokens */
async function sessions(db, tokens) {
  const result = await db.query(
    `SELECT s.token_hash,ARRAY(SELECT role FROM app.user_roles WHERE user_id=u.id ORDER BY role) AS roles
 FROM app.sessions s JOIN app.users u ON u.id=s.user_id
 WHERE s.token_hash=ANY($1::text[]) AND u.enabled AND s.revoked_at IS NULL
 AND s.expires_at>now() AND s.last_seen>now()-interval '30 minutes'`,
    [tokens],
  )
  return new Map(
    result.rows.map((row) => [
      row.token_hash,
      /** @type {string[]} */ (row.roles),
    ]),
  )
}

/** @param {import('node:http').Server} server @param {Pool} db @param {URL} origin @param {import('pino').Logger} log */
export function startLive(server, db, origin, log) {
  const io = new Server(server, {
    transports: ['websocket'],
    serveClient: false,
    maxHttpBufferSize: 2048,
    connectTimeout: 5000,
    allowRequest(req, done) {
      done(
        null,
        req.headers.host === origin.host &&
          req.headers.origin === origin.origin &&
          !req.headers.authorization &&
          io.engine.clientsCount < 128,
      )
    },
  })
  io.use(async (socket, next) => {
    try {
      const token = socketIdentity(
        socket.request.headers.cookie,
        socket.handshake.auth?.csrfToken,
      )
      if (!token) throw Error()
      const roles = (await sessions(db, [token])).get(token) ?? []
      permit({ id: '', username: '', roles }, 'read')
      socket.data = { token, roles }
      next()
    } catch {
      next(Error('Access denied'))
    }
  })
  io.on('connection', (socket) => {
    socket.onAny(() => socket.disconnect(true))
    if (Date.now() - pulse < 10000) socket.emit('pulse')
  })
  /** @type {Map<string,Hint>} */
  const pending = new Map()
  let pulse = 0,
    sent = 0,
    checked = 0,
    busy = false,
    stopping = false,
    overflow = false
  /** @type {import('pg').PoolClient|undefined} */
  let listener
  async function listen() {
    const client = await db.connect()
    if (stopping) {
      client.release(true)
      return
    }
    listener = client
    function lost() {
      if (listener !== client) return
      listener = undefined
      pulse = 0
      client.release(true)
    }
    client.once('error', lost)
    client.once('end', lost)
    client.on('notification', ({ payload }) => {
      if (payload === 'pulse') {
        pulse = Date.now()
        return
      }
      if (!io.sockets.sockets.size) return
      try {
        const hint = hintSchema.parse(JSON.parse(payload ?? ''))
        const key = hint.kind + hint.id
        if ((pending.get(key)?.version ?? 0) >= hint.version) return
        if (pending.size >= 256) {
          overflow = true
          return
        }
        pending.set(key, hint)
      } catch {
        log.warn('ignored invalid live hint')
      }
    })
    try {
      await client.query('LISTEN ops_live')
    } catch (error) {
      lost()
      throw error
    }
  }
  async function flush() {
    if (!listener) await listen()
    const sockets = [...io.sockets.sockets.values()]
    if (
      !sockets.length ||
      (!pending.size && pulse === sent && Date.now() - checked < 5000)
    )
      return
    const valid = await sessions(
      db,
      sockets.map((s) => s.data.token),
    )
    checked = Date.now()
    const batch = [...pending.values()]
    pending.clear()
    for (const s of sockets) {
      const roles = valid.get(s.data.token)
      if (!roles || roles.join() !== s.data.roles.join()) {
        s.emit('sessionChanged')
        s.disconnect(true)
        continue
      }
      if (pulse && pulse !== sent) s.emit('pulse')
      if (overflow) s.emit('refresh')
      else {
        const allowed = batch.filter(
          (h) => h.kind !== 'ledger' || roles.includes('finance'),
        )
        if (allowed.length) s.emit('changes', allowed)
      }
    }
    overflow = false
    sent = pulse
  }
  const timer = setInterval(async () => {
    if (busy) return
    busy = true
    try {
      await flush()
    } catch {
      log.warn('live updates unavailable')
      io.disconnectSockets(true)
    } finally {
      busy = false
    }
  }, 750)
  return async () => {
    stopping = true
    clearInterval(timer)
    const client = listener
    listener = undefined
    client?.release(true)
    await io.close()
  }
}
