import { ApiError, currentContext } from '@reconplus/observability/index.js'
import { Agent, request } from 'node:http'

// Bound simultaneous connections per service. Queueing counts against the
// request deadline. Native HTTP does not follow redirects or replay writes.
const upstreamAgent = new Agent({
  keepAlive: true,
  maxSockets: 8,
  maxFreeSockets: 8,
  scheduling: 'fifo',
  timeout: 20000,
})
/** @param {URL} target @param {Record<string,string>} headers
 * @param {Buffer|undefined} bytes @param {Agent} agent
 * @returns {Promise<import('node:http').IncomingMessage>} */
function exchange(target, headers, bytes, agent) {
  return new Promise((resolve, reject) => {
    const req = request(
      target,
      {
        agent,
        headers,
        method: bytes ? 'POST' : 'GET',
        signal: AbortSignal.timeout(bytes ? 30000 : 10000),
      },
      resolve,
    )
    req.once('error', reject)
    req.end(bytes)
  })
}
const services = new Map(
  Object.entries({
    payments: 'payments:4001',
    intake: 'webhook-intake:4002',
    ledger: 'ledger:4003',
    recon: 'recon:4004',
    gateway: 'chaos-gateway:4005',
  }),
)
/** @typedef {{service:string,path:string,token?:string,headers?:Record<string,string>,bytes?:Buffer}} Call */
/** @typedef {{status:number,body:import('pg').QueryResultRow,headers:Record<string,string>}} Reply */
/** @typedef {(input:Call)=>Promise<Reply>} Send */
/** @param {(name:string)=>string} secret @returns {Send} */
export function client(secret, agent = upstreamAgent) {
  return async ({ service, path, token, headers = {}, bytes }) => {
    const host = services.get(service)
    if (!host || !/^\/(api|internal)\/v1\//.test(path))
      throw new ApiError('INTERNAL')
    const target = new URL('http://' + host + path)
    if (target.host !== host) throw new ApiError('INTERNAL')
    if (token) headers.authorization = 'Bearer ' + secret(token)
    headers['x-correlation-id'] = String(currentContext()?.correlationId)
    try {
      const response = await exchange(target, headers, bytes, agent)
      const status = response.statusCode
      if (
        !status ||
        (status >= 300 && status < 400) ||
        (token && status === 401)
      ) {
        response.destroy()
        throw new ApiError('UNAVAILABLE')
      }
      const selected = Object.fromEntries(
        ['location', 'etag', 'retry-after'].flatMap((k) => {
          const value = response.headers[k]
          return typeof value === 'string' &&
            value &&
            (k !== 'location' || value.startsWith('/api/v1/'))
            ? [[k, value]]
            : []
        }),
      )
      const chunks = []
      let size = 0
      for await (const chunk of response) {
        size += chunk.byteLength
        if (size > 24 * 1024 * 1024) throw new ApiError('UNAVAILABLE')
        chunks.push(chunk)
      }
      const body = JSON.parse(Buffer.concat(chunks).toString())
      if (!body || typeof body !== 'object') throw new ApiError('UNAVAILABLE')
      return { status, body, headers: selected }
    } catch {
      throw new ApiError('UNAVAILABLE')
    }
  }
}
/** @param {import('express').Response} res @param {Reply} reply */
export function forward(res, { status, headers, body }) {
  if (status >= 400) res.type('application/problem+json')
  res.set(headers).status(status).json(body)
}
/** @param {Promise<Reply>} reply */
export async function optional(reply) {
  try {
    const r = await reply
    return r.status === 200 ? r.body : null
  } catch {
    return null
  }
}
