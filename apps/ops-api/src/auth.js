import { createHash, randomBytes, timingSafeEqual } from 'node:crypto'
import { z } from 'zod'
import { transaction } from '@reconplus/messaging/database.js'
import { ApiError, currentContext } from '@reconplus/observability/index.js'
import { verifyPassword } from '../../../infra/tools/argon.mjs'

/** @typedef {import('pg').Pool} Pool */
/** @typedef {import('express').Request} Request */
/** @typedef {import('express').Response} Response */
/** @typedef {{id:string,username:string,roles:string[]}} User */
const credentials = z.strictObject({
  username: z.string().regex(/^[a-z0-9_.-]{1,64}$/),
  password: z.string().min(1).max(256),
})
const rights = {
  read: ['viewer', 'operator', 'finance', 'admin'],
  reconcile: ['operator', 'finance'],
  finance: ['finance'],
  administer: ['admin'],
}
/** @param {User} user @param {keyof rights} permission */
export function permit(user, permission) {
  if (!user.roles.some((role) => rights[permission].includes(role)))
    throw new ApiError('FORBIDDEN')
}
/** @param {string|Buffer} value */
export function hash(value) {
  return createHash('sha256').update(value).digest('hex')
}
/** @param {Pool|import('pg').PoolClient} db @param {string|null} actor @param {string} action @param {string} target @param {string} result @param {string|null} [reason] */
export async function audit(db, actor, action, target, result, reason = null) {
  const ctx = currentContext()
  const { rows } = await db.query(
    `INSERT INTO app.audit_events(actor,action,target,reason,request_id,correlation_id,result)
 VALUES($1,$2,$3,$4,$5,$6,$7) RETURNING id`,
    [actor, action, target, reason, ctx?.requestId, ctx?.correlationId, result],
  )
  return String(rows[0].id)
}
/** @param {Pool} db @param {string} bucket @param {number} max */
async function limit(db, bucket, max) {
  const { rows } = await db.query(
    `INSERT INTO app.limits AS l VALUES($1,now()+interval '1 minute',1)
 ON CONFLICT(bucket) DO UPDATE SET attempts=CASE WHEN l.until_at<=now() THEN 1 ELSE l.attempts+1 END,
 until_at=CASE WHEN l.until_at<=now() THEN excluded.until_at ELSE l.until_at END RETURNING attempts`,
    [bucket],
  )
  if (rows[0].attempts > max) throw new ApiError('THROTTLED')
}
/** @param {string|undefined} header */
function sessionToken(header) {
  const items =
    header
      ?.split(';')
      .map((s) => s.trim())
      .filter((s) => s.startsWith('rp_session=')) ?? []
  const value = items[0]?.slice('rp_session='.length)
  return items.length === 1 && /^[0-9a-f]{64}$/.test(value) ? value : ''
}
/** @param {Request} req */
function cookie(req) {
  return sessionToken(req.get('cookie'))
}
/** @param {string|undefined} header @param {unknown} proof */
export function socketIdentity(header, proof) {
  const token = sessionToken(header)
  if (
    !token ||
    typeof proof !== 'string' ||
    !/^[0-9a-f]{64}$/.test(proof) ||
    !timingSafeEqual(Buffer.from(proof), Buffer.from(csrf(token)))
  )
    return null
  return hash(token)
}
/** @param {string} token */
function csrf(token) {
  return hash('csrf:' + token)
}
/** @param {Request} req @param {URL} origin */
function checkOrigin(req, origin) {
  if (
    req.get('host') !== origin.host ||
    req.get('origin') !== origin.origin ||
    (req.get('sec-fetch-site') && req.get('sec-fetch-site') !== 'same-origin')
  )
    throw new ApiError('FORBIDDEN')
}
/** @param {URL} origin */
function options(origin) {
  return {
    httpOnly: true,
    secure: origin.protocol === 'https:',
    sameSite: /** @type {const} */ ('strict'),
    path: '/',
  }
}
let hashing = 0
/** @param {Pool} db @param {URL} origin @returns {import('express').RequestHandler} */
export function login(db, origin) {
  return async (req, res) => {
    checkOrigin(req, origin)
    await limit(db, 'login:' + req.ip, 30)
    const input = credentials.safeParse(req.body)
    if (!input.success) throw new ApiError('INVALID')
    const { username, password } = input.data
    await limit(db, 'username:' + hash(username), 5)
    const {
      rows: [row],
    } = await db.query(
      'SELECT id,password_hash FROM app.users WHERE username=$1 AND enabled',
      [username],
    )
    if (hashing >= 4) throw new ApiError('THROTTLED')
    hashing++
    try {
      if (!(await verifyPassword(password, row?.password_hash)) || !row)
        throw new ApiError('UNAUTHORIZED')
    } finally {
      hashing--
    }
    const token = randomBytes(32).toString('hex')
    const user = await transaction(db, async (c) => {
      const {
        rows: [user],
      } = await c.query(
        `SELECT id,username,ARRAY(SELECT role FROM app.user_roles WHERE user_id=u.id ORDER BY role) roles
 FROM app.users u WHERE id=$1 AND enabled AND password_hash=$2`,
        [row.id, row.password_hash],
      )
      if (!user) throw new ApiError('UNAUTHORIZED')
      await c.query('DELETE FROM app.limits WHERE until_at<=now()')
      await c.query('DELETE FROM app.sessions WHERE expires_at<=now()')
      await c.query(
        'UPDATE app.sessions SET revoked_at=now() WHERE token_hash=$1 AND revoked_at IS NULL',
        [hash(cookie(req))],
      )
      await c.query(
        "INSERT INTO app.sessions(token_hash,user_id,expires_at) VALUES($1,$2,now()+interval '8 hours')",
        [hash(token), user.id],
      )
      await audit(c, user.id, 'login', 'session', 'SUCCESS')
      return user
    })
    res
      .cookie('rp_session', token, { ...options(origin), maxAge: 8 * 3600000 })
      .json({ user, csrfToken: csrf(token) })
  }
}
/** @param {Pool} db @param {URL} origin @returns {import('express').RequestHandler} */
export function authenticate(db, origin) {
  return async (req, res, next) => {
    const token = cookie(req)
    if (!token || req.get('authorization')) throw new ApiError('UNAUTHORIZED')
    if (req.get('host') !== origin.host) throw new ApiError('FORBIDDEN')
    const {
      rows: [user],
    } = await db.query(
      `UPDATE app.sessions s SET last_seen=now() FROM app.users u
 WHERE s.token_hash=$1 AND s.user_id=u.id AND u.enabled AND s.revoked_at IS NULL AND s.expires_at>now()
 AND s.last_seen>now()-interval '30 minutes'
 RETURNING u.id,u.username,ARRAY(SELECT role FROM app.user_roles WHERE user_id=u.id ORDER BY role) roles`,
      [hash(token)],
    )
    if (!user) throw new ApiError('UNAUTHORIZED')
    res.locals.user = user
    await limit(db, 'user:' + user.id, 300)
    const csrfToken = csrf(token)
    if (!['GET', 'HEAD'].includes(req.method)) {
      checkOrigin(req, origin)
      const given = req.get('x-csrf-token') ?? ''
      if (
        !/^[a-f0-9]{64}$/.test(given) ||
        !timingSafeEqual(Buffer.from(given), Buffer.from(csrfToken))
      )
        throw new ApiError('FORBIDDEN')
    }
    res.locals.csrfToken = csrfToken
    next()
  }
}
/** @param {Pool} db @param {URL} origin @returns {import('express').RequestHandler} */
export function logout(db, origin) {
  return async (req, res) => {
    await transaction(db, async (c) => {
      await c.query(
        'UPDATE app.sessions SET revoked_at=now() WHERE token_hash=$1',
        [hash(cookie(req))],
      )
      await audit(c, res.locals.user.id, 'logout', 'session', 'SUCCESS')
    })
    res.clearCookie('rp_session', options(origin)).sendStatus(204)
  }
}
