import { afterAll, beforeAll, expect, it, vi } from 'vitest'
import { request } from 'node:https'
import { execFileSync, spawnSync } from 'node:child_process'
import { once } from 'node:events'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { edge } from '../../infra/sandbox/edge.mjs'
import { gateway } from '../../infra/sandbox/guest.mjs'
import { SandboxSlot } from '../../infra/sandbox/slot.mjs'

const origin = 'https://localhost'
const socket =
  process.platform === 'win32'
    ? '\\\\.\\pipe\\rp-' + crypto.randomUUID()
    : join(tmpdir(), 'rp-' + crypto.randomUUID())
const current = '/api/v1/sessions/current'
const enter = '/api/v1/guest'
const proof = { origin, 'x-reconplus-guest': 'enter' }
const start = vi.fn()
const driver = {
  lock: async () => () => {},
  create: async () => ({ origin: 'http://127.0.0.1:55555' }),
  cleanup: async () => {},
  verify: async () => {},
  seed: async () => {},
  viewer: async () => 'secret-upstream',
}
const slot = new SandboxSlot(driver)
slot.experiments = () => ({ start })
const guest = gateway(slot, origin, '<html lang="en">')
let tls, server, inner
beforeAll(async () => {
  const openssl =
    process.env.OPENSSL_BIN ||
    (process.platform === 'win32'
      ? 'C:/Program Files/Git/usr/bin/openssl.exe'
      : 'openssl')
  const pem = execFileSync(
    openssl,
    [
      'req',
      '-x509',
      '-newkey',
      'rsa:2048',
      '-nodes',
      '-days',
      '1',
      '-subj',
      '/CN=localhost',
      '-addext',
      'subjectAltName=DNS:localhost',
      '-keyout',
      '-',
      '-out',
      '-',
    ],
    { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] },
  )
  tls = {
    key: pem.slice(0, pem.indexOf('-----BEGIN CERTIFICATE')),
    cert: pem.slice(pem.indexOf('-----BEGIN CERTIFICATE')),
  }
  await slot.start()
  inner = guest.app.listen(socket)
  await once(inner, 'listening')
  server = edge(origin, tls, socket).listen(0, '127.0.0.1')
  await once(server, 'listening')
})
afterAll(async () => {
  server?.close()
  inner?.close()
  guest.close()
  await slot.stop()
})
function call(method, path, headers = {}, body = '') {
  return new Promise((resolve, reject) => {
    const req = request(
      {
        method,
        path,
        host: '127.0.0.1',
        port: server.address().port,
        agent: false,
        servername: 'localhost',
        ca: tls.cert,
        headers: { host: 'localhost', ...headers },
      },
      async (res) => {
        let text = ''
        for await (const chunk of res) text += chunk
        resolve({ status: res.statusCode, headers: res.headers, text })
      },
    )
    req.on('error', reject)
    req.end(body)
  })
}
it('rejects unsafe production defaults without Docker or secret output', () => {
  for (const file of ['run', 'edge']) {
    const result = spawnSync(
      process.execPath,
      ['infra/sandbox/' + file + '.mjs'],
      {
        encoding: 'utf8',
        timeout: 4000,
        env: {
          ...process.env,
          NODE_ENV: 'production',
          RECONPLUS_ORIGIN: 'http://sensitive.invalid',
          RECONPLUS_CERT: 'private-example',
        },
      },
    )
    expect(result.status).toBe(1)
    expect(result.stderr).not.toMatch(/sensitive|private-example|stack|file:/)
  }
  expect(() => edge('http://localhost', tls)).toThrow()
  expect(() => gateway(slot, 'http://0.0.0.0:41804', '')).toThrow()
})
it('rejects untrusted origins, forwarded hosts and oversized writes before admission', async () => {
  expect(server.maxConnections).toBe(64)
  expect(typeof inner.address()).toBe('string')
  for (const h of [
    { origin: 'null' },
    { origin: 'https://elsewhere.invalid' },
    { host: 'wrong', 'x-forwarded-host': 'localhost' },
    { authorization: 'Bearer forbidden' },
    { 'sec-fetch-site': 'cross-site' },
  ]) {
    expect((await call('POST', enter, { ...proof, ...h })).status).toBe(403)
  }
  expect(
    (await call('GET', current, { origin: 'https://elsewhere.invalid' }))
      .status,
  ).toBe(403)
  expect((await call('POST', enter, proof, 'a'.repeat(513))).status).toBe(413)
  expect(slot.state).toBe('ready')
})
it('isolates visitors over TLS and blocks direct simulator and viewer writes', async () => {
  const first = await call('POST', enter, proof)
  expect(first.status).toBe(204)
  const raw = first.headers['set-cookie'][0]
  expect(raw).toMatch(/^__Host-rp_guest=[a-f0-9]{64};/)
  for (const part of ['Path=/;', 'Secure', 'HttpOnly', 'SameSite=Strict'])
    expect(raw).toContain(part)
  expect(raw).not.toContain('Domain=')
  expect(first.headers['strict-transport-security']).toBeTruthy()
  const cookie = raw.split(';')[0]
  expect((await call('POST', enter, proof)).status).toBe(409)
  expect(
    (await call('GET', current, { cookie: 'rp_guest=' + cookie.split('=')[1] }))
      .status,
  ).toBe(401)
  expect(
    (await call('GET', current, { cookie: cookie + '; ' + cookie })).status,
  ).toBe(401)
  const session = await call('GET', current, { cookie })
  expect(session.text).not.toContain('secret-upstream')
  const auth = {
    cookie,
    origin,
    'x-csrf-token': JSON.parse(session.text).csrfToken,
  }
  expect((await call('POST', '/api/v1/chaos/scenarios', auth)).status).toBe(403)
  const viewer = await call('POST', enter + '/role/viewer', auth)
  expect(viewer.status).toBe(200)
  auth['x-csrf-token'] = JSON.parse(viewer.text).csrfToken
  expect(
    (
      await call(
        'POST',
        enter + '/experiments',
        {
          ...auth,
          'content-type': 'application/json',
          'idempotency-key': crypto.randomUUID(),
        },
        '{}',
      )
    ).status,
  ).toBe(403)
  expect(start).not.toHaveBeenCalled()
  const reset = await call('POST', enter + '/reset', auth)
  expect(reset.status).toBe(202)
  expect(reset.headers['set-cookie'][0]).toContain('Secure')
  expect((await call('GET', current, { cookie })).status).toBe(401)
  const fresh = reset.headers['set-cookie'][0].split(';')[0]
  expect(fresh).not.toBe(cookie)
  const next = await call('GET', current, { cookie: fresh })
  expect(next.status).toBe(200)
  const end = await call('DELETE', current, {
    origin,
    cookie: fresh,
    'x-csrf-token': JSON.parse(next.text).csrfToken,
  })
  expect(end.status).toBe(204)
  expect(end.headers['set-cookie'][0]).toContain('__Host-rp_guest=; Path=/;')
  expect((await call('GET', current, { cookie: fresh })).status).toBe(401)
})
it('fails closed without exposing a private socket or request material', async () => {
  const offline = edge(origin, tls, socket + '-absent').listen(0, '127.0.0.1')
  await once(offline, 'listening')
  const live = server
  try {
    server = offline
    const reply = await call('GET', '/api/v1/overview?q=secret', {
      cookie: 'private=secret',
    })
    expect(reply.status).toBe(503)
    expect(reply.text).toBe('')
  } finally {
    server = live
    offline.close()
  }
})
