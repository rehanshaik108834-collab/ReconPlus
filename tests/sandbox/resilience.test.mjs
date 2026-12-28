import { it, expect } from 'vitest'
import request from 'supertest'
import { guard, waitingRoom } from '../../infra/sandbox/resilience.mjs'
import { gateway } from '../../infra/sandbox/guest.mjs'
import { SandboxSlot } from '../../infra/sandbox/slot.mjs'

const limit = { start: 1000, end: 101000, bytes: 1000, paise: 1000 }
it.each(['bytes', 'paise', 'time'])(
  'enforces warning, drain and latched cutoff for %s',
  (key) => {
    let value = 0
    const time = () => 1000 + (key === 'time' ? value * 100 : 0)
    const poll = guard(
      limit,
      () => ({ bytes: 0, paise: 0, at: time(), [key]: value }),
      time,
    )
    for (const [n, status] of [
      [499, 'open'],
      [500, 'warning'],
      [750, 'drain'],
      [900, 'closed'],
      [0, 'closed'],
    ]) {
      value = n
      expect(poll()).toBe(status)
    }
  },
)
it.each([
  { at: 1000 },
  { at: 61001 },
  { bytes: -1 },
  { bytes: 1 },
  { paise: null },
  { at: NaN },
])(
  'fails closed on missing, stale, future or regressing counters %j',
  (change) => {
    let sample = { at: 61000, bytes: 10, paise: 0 }
    const check = guard(
      limit,
      () => sample,
      () => 61000,
    )
    expect(check()).toBe('warning')
    sample = { ...sample, ...change }
    expect(check()).toBe('closed')
  },
)
it('rejects invalid limits, offline telemetry and expired windows', () => {
  expect(() => guard({ ...limit, bytes: 0 }, () => null)).toThrow()
  expect(
    guard(
      limit,
      () => null,
      () => 1000,
    )(),
  ).toBe('closed')
  expect(
    guard(
      limit,
      () => ({ at: 101000, bytes: 0, paise: 0 }),
      () => 101000,
    )(),
  ).toBe('closed')
})
it('expires abandoned places and keeps refreshed positions in order', () => {
  let now = 0
  const q = waitingRoom(() => now)
  q.turn(null, false)
  const second = q.turn(null, false)
  now = 20000
  expect(q.turn(second.id, true).position).toBe(2)
  now = 60000
  expect(q.turn(second.id, true)).toBeNull()
  expect(q.size).toBe(1)
  now = 80000
  expect(q.size).toBe(0)
})
it('admits one concurrent visitor, enforces FIFO, releases old sessions and drains', async () => {
  let phase = 'open'
  const slot = new SandboxSlot({
    lock: async () => () => {},
    cleanup: async () => {},
    create: async () => ({ origin: 'http://127.0.0.1:4000' }),
    verify: async () => {},
    seed: async () => {},
    viewer: async () => 'private',
  })
  await slot.start()
  const origin = 'https://example.test'
  const guest = gateway(slot, origin, '<html lang="en">', Date.now, () => phase)
  const client = request(guest.app)
  const call = (method, url, cookie = '') =>
    client[method](url)
      .set('Host', 'example.test')
      .set('Origin', origin)
      .set('Cookie', cookie)
  const enter = (cookie, mode = 'join') =>
    call('post', '/api/v1/guest', cookie)
      .set('X-ReconPlus-Guest', 'enter')
      .set('X-ReconPlus-Queue', mode)
  const current = '/api/v1/sessions/current'
  const token = (res, name) =>
    res.headers['set-cookie']
      .find((s) => s.startsWith('__Host-rp_' + name + '='))
      .split(';')[0]
  try {
    const replies = await Promise.all(Array.from({ length: 5 }, () => enter()))
    expect(replies.map((r) => r.status).sort()).toEqual([
      202, 202, 202, 204, 429,
    ])
    const owner = token(
      replies.find((r) => r.status === 204),
      'guest',
    )
    const queue = replies
      .filter((r) => r.status === 202)
      .sort((a, b) => a.body.position - b.body.position)
    expect(queue.map((r) => r.body.position)).toEqual([1, 2, 3])
    const [first, second, third] = queue.map((r) => token(r, 'wait'))
    expect(guest.status().waiting).toBe(3)
    await enter(third, 'leave').expect(204)
    const session = await call('get', current, owner).expect(200)
    await call('delete', current, owner)
      .set('x-csrf-token', session.body.csrfToken)
      .expect(204)
    await call('get', current, owner).expect(401)
    await enter(second).expect(202, { position: 2 })
    const next = token(await enter(first).expect(204), 'guest')
    expect(next).not.toBe(owner)
    phase = 'drain'
    await enter(second).expect(503)
    await call('get', current, next).expect(200)
    expect(guest.status().waiting).toBe(0)
    phase = 'closed'
    await call('get', current, next).expect(401)
    await enter().expect(503)
    await call('get', '/').expect(200)
  } finally {
    guest.close()
    await slot.stop()
  }
})
it('keeps admission closed after a backwards clock jump or a meter read failure', () => {
  let now = 2000
  let failed = false
  const check = guard(
    limit,
    () => {
      if (failed) throw Error('unavailable')
      return { at: 1000, bytes: 0, paise: 0 }
    },
    () => now,
  )
  expect(check()).toBe('open')
  now = 1999
  expect(check()).toBe('closed')
  now = 2100
  expect(check()).toBe('closed')
  const offline = guard(
    limit,
    () => {
      if (failed) throw Error('unavailable')
      return { at: now, bytes: 0, paise: 0 }
    },
    () => now,
  )
  expect(offline()).toBe('open')
  failed = true
  expect(offline()).toBe('closed')
  failed = false
  expect(offline()).toBe('closed')
})
it('meters elapsed time and dedicated interface traffic and refuses a reboot or counter reset', async () => {
  const { estimate } = await import('../../infra/sandbox/meter.mjs')
  const config = {
    start: 1000,
    end: 3601000,
    baseTx: 20,
    bootId: 'one',
    hourlyPaise: 800,
    gibPaise: 1200,
    fixedPaise: 50,
  }
  expect(estimate(config, 'one', 20 + 2 ** 29, 1801000)).toEqual({
    at: 1801000,
    bytes: 2 ** 29,
    paise: 1050,
  })
  expect(() => estimate(config, 'two', 22, 2000)).toThrow()
  expect(() => estimate(config, 'one', 19, 2000)).toThrow()
  expect(() => estimate(config, 'one', 20, config.end)).toThrow()
})
