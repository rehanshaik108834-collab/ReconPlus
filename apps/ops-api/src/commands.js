import { z } from 'zod'
import { ApiError, currentContext } from '@reconplus/observability/index.js'
import { transaction } from '@reconplus/messaging/database.js'
import { hash, audit } from './auth.js'
import { optional } from './upstream.js'

/** @param {unknown} input @param {number} [depth] @returns {unknown} */
function canonical(input, depth = 0) {
  if (depth > 32) throw new ApiError('INVALID')
  if (Array.isArray(input)) return input.map((v) => canonical(v, depth + 1))
  if (input && typeof input === 'object')
    return Object.fromEntries(
      Object.entries(input)
        .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
        .map(([k, v]) => [k, canonical(v, depth + 1)]),
    )
  return input
}
/** @param {Buffer} bytes @param {string} type */
async function formDigest(bytes, type) {
  if (!Buffer.isBuffer(bytes) || !type.startsWith('multipart/form-data;'))
    throw new ApiError('MALFORMED')
  const form = await new Response(new Uint8Array(bytes), {
    headers: { 'content-type': type },
  })
    .formData()
    .catch(() => null)
  if (!form) throw new ApiError('MALFORMED')
  const { file, ...fields } = Object.fromEntries(form)
  if (
    !(file instanceof File) ||
    new Set(form.keys()).size !== Array.from(form.keys()).length ||
    Object.values(fields).some((v) => typeof v !== 'string')
  )
    throw new ApiError('INVALID')
  return { fields, file: hash(Buffer.from(await file.arrayBuffer())) }
}
/** @typedef {import('./upstream.js').Call} Call */
/** @typedef {import('./upstream.js').Reply} Reply */
/** @param {import('pg').Pool} db @param {import('./upstream.js').Send} send @param {import('express').Request} req
 * @param {{actor:string,action:string,target:string,call:Call,conditional?:boolean,replayId?:string}} plan @returns {Promise<Reply>} */
export async function command(
  db,
  send,
  req,
  { actor, action, target, call, conditional, replayId },
) {
  const key = req.get('idempotency-key'),
    tag = req.get('if-match')
  if (!key || !/^[\x21-\x7e]{1,128}$/.test(key) || (conditional && !tag))
    throw new ApiError('MALFORMED')
  const type = req.get('content-type') ?? ''
  const upload = action === 'import'
  const input = upload ? await formDigest(req.body, type) : req.body
  if (!input || typeof input !== 'object' || Array.isArray(input))
    throw new ApiError('INVALID')
  const reason = upload ? null : (input.reason ?? null)
  if (
    reason !== null &&
    !z
      .string()
      .trim()
      .min(1)
      .max(512)
      .regex(/^[^\p{Cc}\p{Cs}]+$/u)
      .safeParse(reason).success
  )
    throw new ApiError('INVALID')
  const scope = action === 'acceptRisk' ? 'case' : action
  const identity = hash(JSON.stringify([actor, scope, target, key]))
  const digest = hash(JSON.stringify([canonical(input), tag]))
  const saved = await transaction(db, async (c) => {
    await c.query(
      `INSERT INTO app.commands(identity,actor,action,digest) VALUES($1,$2,$3,$4) ON CONFLICT DO NOTHING`,
      [identity, actor, action, digest],
    )
    const {
      rows: [row],
    } = await c.query(
      'SELECT digest,status,response FROM app.commands WHERE identity=$1',
      [identity],
    )
    if (row.digest !== digest) throw new ApiError('IDEMPOTENCY_CONFLICT')
    await audit(
      c,
      actor,
      action,
      target,
      row.status ? 'CACHED' : 'ADMITTED',
      reason,
    )
    return row.response
  })
  if (saved) return saved
  // Never hold a database connection across HTTP. Owners deduplicate the same key after a timeout or concurrent retry.
  const response = await send({
    ...call,
    bytes: upload ? req.body : Buffer.from(JSON.stringify(input)),
    headers: {
      'content-type': upload ? type : 'application/json',
      'idempotency-key': identity,
      ...(tag ? { 'if-match': tag } : {}),
    },
  })
  if (response.status >= 400) {
    await audit(db, actor, action, target, 'HTTP_' + response.status, reason)
    return response
  }
  const state = replayId
    ? await optional(
        send({ ...call, path: call.path.slice(0, -'/replays'.length) }),
      )
    : null
  return transaction(db, async (c) => {
    const auditId = await audit(
      c,
      actor,
      action,
      target,
      'HTTP_' + response.status,
      reason,
    )
    if (replayId) {
      const { replayId: id, result } = response.body
      await c.query(
        `INSERT INTO app.replay_requests(id,failure_id,actor,reason,result,request_id)
 VALUES($1,$2,$3,$4,$5,$6) ON CONFLICT DO NOTHING`,
        [id, replayId, actor, reason, result, currentContext()?.requestId],
      )
      if (state?.status === 'RESOLVED')
        await c.query(
          "UPDATE app.failed_deliveries SET status='RESOLVED' WHERE id=$1",
          [replayId],
        )
      response.body.auditId = auditId
    }
    const saved = await c.query(
      `UPDATE app.commands SET response=$2,status=$3,job_id=$4,completed_at=now()
 WHERE identity=$1 AND status IS NULL`,
      [identity, response, response.status, response.body.jobId ?? null],
    )
    if (saved.rowCount) return response
    return (
      await c.query('SELECT response FROM app.commands WHERE identity=$1', [
        identity,
      ])
    ).rows[0].response
  })
}
