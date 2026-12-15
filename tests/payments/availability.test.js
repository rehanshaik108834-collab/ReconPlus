import { expect, test, vi } from 'vitest'
import { EventEmitter, once } from 'node:events'
import request from 'supertest'
import { logger } from '@reconplus/observability/index.js'
import { lifecycle } from '@reconplus/observability/lifecycle.js'
import { createApp } from '../../apps/payments/src/http.js'
import { authenticate } from '../../apps/payments/src/store.js'

test('only checkouts queued before the merchant read share a lookup', async () => {
  const auth = 'Bearer ' + 'a'.repeat(64)
  const reads = new EventEmitter()
  const query = vi
    .fn()
    .mockResolvedValue({ rows: [] })
    .mockImplementationOnce(async () => {
      reads.emit('started')
      await once(reads, 'release')
      return { rows: [{ id: 'merchant' }] }
    })
  const db = /** @type {import('pg').Pool} */ (
    /** @type {unknown} */ ({ query })
  )
  const together = Promise.all(
    Array.from({ length: 100 }, () => authenticate(db, auth, true)),
  )
  await once(reads, 'started')
  expect(query).toHaveBeenCalledTimes(1)
  await expect(authenticate(db, auth, true)).rejects.toMatchObject({
    code: 'UNAUTHORIZED',
  })
  reads.emit('release')
  expect((await together).every((row) => row.id === 'merchant')).toBe(true)
  expect(query).toHaveBeenCalledTimes(2)
  expect(JSON.stringify(query.mock.calls)).not.toContain(auth.slice(7))
})

test('checkout lookups isolate pools, credentials and non-checkout requests', async () => {
  const query = vi.fn().mockResolvedValue({ rows: [] })
  const pool = () =>
    /** @type {import('pg').Pool} */ (/** @type {unknown} */ ({ query }))
  const db = pool()
  const auth = 'Bearer ' + 'a'.repeat(64)
  const results = await Promise.allSettled([
    authenticate(db, auth, true),
    authenticate(db, 'Bearer ' + 'b'.repeat(64), true),
    authenticate(db, auth, false),
    authenticate(pool(), auth, true),
  ])
  expect(query).toHaveBeenCalledTimes(4)
  expect(
    results.every(
      (r) => r.status === 'rejected' && r.reason.code === 'UNAUTHORIZED',
    ),
  ).toBe(true)
})

test('payment admission distinguishes transient database failures from internal errors', async () => {
  const query = vi.fn()
  const service = request(
    createApp({
      db: /** @type {import('pg').Pool} */ (/** @type {unknown} */ ({ query })),
      life: lifecycle([]),
      log: logger('payments', 'silent'),
      controlToken: 'a'.repeat(64),
      recoveryToken: 'b'.repeat(64),
    }),
  )
  const submit = () =>
    service
      .post('/api/v1/payments')
      .set('authorization', 'Bearer ' + 'c'.repeat(64))
      .send({})
  for (const error of [
    new Error('timeout exceeded when trying to connect'),
    new Error('Connection terminated due to connection timeout'),
    Object.assign(new Error('too many connections'), { code: '53300' }),
    Object.assign(new Error('lock timeout'), { code: '55P03' }),
  ]) {
    query.mockRejectedValueOnce(error)
    const result = await submit().expect(503).expect('Retry-After', '1')
    expect(result.body).toMatchObject({ code: 'UNAVAILABLE', retryable: true })
    expect(result.text).not.toContain(error.message)
  }
  query.mockRejectedValueOnce(new Error('unexpected failure'))
  const result = await submit().expect(500)
  expect(result.body).toMatchObject({ code: 'INTERNAL', retryable: false })
  expect(result.headers['retry-after']).toBeUndefined()
})
