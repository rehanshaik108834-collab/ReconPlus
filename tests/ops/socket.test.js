import { createServer } from 'node:http'
import { EventEmitter, once } from 'node:events'
import { randomUUID } from 'node:crypto'
import { io } from 'socket.io-client'
import { test, expect, vi } from 'vitest'
import { logger } from '@reconplus/observability/index.js'
import { hash } from '../../apps/ops-api/src/auth.js'
import { startLive } from '../../apps/ops-api/src/live.js'

test('live transport enforces server roles, revocation, batched versions and read-only access after reconnect', async () => {
  const server = createServer()
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const addr = server.address()
  if (!addr || typeof addr === 'string') throw Error('Loopback unavailable')
  const origin = new URL('http://127.0.0.1:' + addr.port)
  const token = 'c'.repeat(64)
  let roles = ['finance']
  const release = vi.fn()
  const listener = Object.assign(new EventEmitter(), {
    query: vi.fn(),
    release,
  })
  const db = /** @type {import('pg').Pool} */ (
    /** @type {unknown} */ ({
      connect: async () => listener,
      query: async () => ({
        rows: roles.length
          ? [{ token_hash: hash(token), roles: [...roles] }]
          : [],
      }),
    })
  )
  const stop = startLive(server, db, origin, logger('test', 'silent'))
  const client = io(origin.origin, {
    autoConnect: false,
    reconnection: false,
    transports: ['websocket'],
    extraHeaders: { Origin: origin.origin, Cookie: 'rp_session=' + token },
    auth: { csrfToken: hash('csrf:' + token), roles: ['admin', 'finance'] },
  })
  /** @param {string} event */
  function wait(event) {
    return new Promise((resolve) => client.once(event, resolve))
  }
  const journal = {
    kind: 'ledger',
    id: randomUUID(),
    time: new Date().toISOString(),
    version: 1,
  }
  const payment = { ...journal, kind: 'payment', version: 3 }
  /** @param {typeof journal} hint */
  function send(hint) {
    listener.emit('notification', { payload: JSON.stringify(hint) })
  }
  try {
    const first = wait('connect')
    client.connect()
    await first
    await vi.waitFor(
      () => expect(listener.query).toHaveBeenCalledWith('LISTEN ops_live'),
      { timeout: 4000 },
    )
    const batch = wait('changes')
    send(journal)
    send(payment)
    send({ ...payment, version: 1 })
    expect(await batch).toEqual([journal, payment])
    const changed = wait('sessionChanged'),
      revoked = wait('disconnect')
    roles = ['viewer']
    send(journal)
    await changed
    await revoked
    const second = wait('connect')
    client.connect()
    await second
    const scoped = wait('changes')
    send(journal)
    send(payment)
    expect(await scoped).toEqual([payment])
    const denied = wait('disconnect')
    client.emit('command', {})
    await denied
    roles = []
    const invalid = wait('connect_error')
    client.connect()
    expect(await invalid).toMatchObject({ message: 'Access denied' })
  } finally {
    client.disconnect()
    await stop()
  }
  expect(release).toHaveBeenCalledOnce()
}, 15000)
