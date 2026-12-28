import { privateGuard } from './resilience.mjs'
import { storyServer } from './story-server.mjs'
import { createServer } from 'node:https'
import { request } from 'node:http'
import { readFileSync } from 'node:fs'
import { pathToFileURL } from 'node:url'
import { trustedRequest, socketPath, checkEdgeIdentity } from './boundary.mjs'
import { restrictServer } from './limits.mjs'

const allowedHeaders = [
  'host',
  'origin',
  'cookie',
  'sec-fetch-site',
  'x-reconplus-guest',
  'x-reconplus-queue',
  'x-csrf-token',
  'idempotency-key',
  'content-length',
  'content-type',
]
function proxy(socket, origin, req, res, story, gate) {
  function reject(status) {
    if (res.destroyed) return
    if (res.headersSent) return res.destroy()
    if (status >= 500 && req.method === 'GET' && !req.url.startsWith('/api/')) {
      res.writeHead(303, {
        location: '/?sandbox=offline',
        'cache-control': 'no-store',
      })
      return res.end()
    }
    res.writeHead(status, { 'cache-control': 'no-store', connection: 'close' })
    res.end()
  }
  if (
    !trustedRequest(req, origin) ||
    !['GET', 'POST', 'DELETE'].includes(req.method) ||
    !/^\/(?!\/)/.test(req.url) ||
    req.url.includes('\\') ||
    req.url.length > 2048 ||
    req.headers.upgrade ||
    req.headers.expect ||
    req.headers['transfer-encoding'] ||
    req.headers['content-encoding']
  )
    return reject(403)
  if (
    Number(req.headers['content-length'] ?? 0) >
    (req.method === 'POST' ? 512 : 0)
  )
    return reject(413)
  if (
    req.method === 'GET' &&
    (req.url.split('?')[0] === '/' || req.url.startsWith('/assets/'))
  )
    return story(req, res)
  if (gate() === 'closed') return reject(503)
  const headers = { connection: 'close' }
  for (const key of allowedHeaders)
    if (req.headers[key] !== undefined) headers[key] = req.headers[key]
  const upstream = request(
    {
      socketPath: socket,
      method: req.method,
      path: req.url,
      headers,
      agent: false,
      signal: AbortSignal.timeout(20000),
    },
    (reply) => {
      reply.on('error', () => reject(502))
      if (res.destroyed) return reply.destroy()
      res.writeHead(reply.statusCode, {
        ...reply.headers,
        'strict-transport-security': 'max-age=86400',
      })
      reply.pipe(res)
    },
  )
  upstream.on('error', () => reject(503))
  res.on('close', () => upstream.destroy())
  req.on('error', () => upstream.destroy())
  req.pipe(upstream)
}
export function edge(origin, tls, socket = socketPath, gate = () => 'open') {
  if (!origin?.startsWith('https://') || new URL(origin).origin !== origin)
    throw Error('Canonical HTTPS origin required')
  const story = storyServer()
  const server = createServer(
    { ...tls, minVersion: 'TLSv1.2', maxHeaderSize: 8192 },
    (req, res) => proxy(socket, origin, req, res, story, gate),
  )
  restrictServer(server)
  server.on('clientError', (_err, client) => client.destroy())
  return server
}

if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(process.argv[1]).href
) {
  try {
    checkEdgeIdentity()
    let meter
    try {
      meter = privateGuard()
    } catch {
      meter = () => 'closed'
    }
    const server = edge(
      process.env.RECONPLUS_ORIGIN,
      {
        cert: readFileSync(process.env.RECONPLUS_CERT),
        key: readFileSync(process.env.RECONPLUS_KEY),
      },
      socketPath,
      meter,
    )
    server.on('error', () => {
      console.error('HTTPS listener unavailable')
      process.exitCode = 1
    })
    server.listen(41805, '127.0.0.1')
  } catch {
    console.error('HTTPS configuration unavailable')
    process.exitCode = 1
  }
}
