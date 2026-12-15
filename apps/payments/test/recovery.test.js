import { expect, test } from 'vitest'
import { schedule } from '../src/sweeper.js'
import { retryDelay } from '../src/throttle.js'
import { inspect, failureKind } from '../src/failures.js'
import { IdentityConflict } from '@reconplus/messaging/delivery.js'

test('unresolved attempts escalate after 15 minutes and stay eligible for slower checks', () => {
  expect(schedule(899999, 1, 0)).toEqual({ escalated: false, delay: 15000 })
  expect(schedule(900000, 8, 0)).toEqual({ escalated: true, delay: 300000 })
  expect(schedule(950000, 10, 460000).delay).toBe(460000)
})
test('Retry-After accepts seconds or an HTTP date and ignores stale or invalid values', () => {
  const at = Date.UTC(2026, 11, 15)
  expect(retryDelay('30', at)).toBe(30000)
  expect(retryDelay(new Date(at + 70000).toUTCString(), at)).toBe(70000)
  for (const bad of [null, 'nonsense', new Date(at - 1000).toUTCString()])
    expect(retryDelay(bad, at)).toBe(0)
})

test('quarantine permanent faults, retry contention and stop on connectivity loss', () => {
  const fault = (/** @type {string} */ code) =>
    Object.assign(new Error('private detail'), { code })
  expect(failureKind(new IdentityConflict())).toBe('IDENTITY_CONFLICT')
  for (const code of ['40001', '55P03', '40P01'])
    expect(failureKind(fault(code))).toBe('TRANSIENT')
  expect(failureKind(fault('23514'))).toBe('REJECTED_DATA')
  for (const code of ['ECONNREFUSED', '08006', '57P01', '53300', 'unknown'])
    expect(() => failureKind(fault(code))).toThrow('private detail')
})

test('delivery parsing preserves routing for broken payloads and rejects mismatched keys', () => {
  const id = crypto.randomUUID(),
    eventId = crypto.randomUUID(),
    causationId = crypto.randomUUID()
  const key = Buffer.from('MOCK_STRIPE:' + id),
    offset = '777'
  const event = {
    type: 'WebhookVerified',
    producer: 'webhook-intake',
    schemaVersion: 1,
    eventId,
    causationId,
    aggregateId: eventId,
    aggregateType: 'receipt',
    sequence: 1,
    correlationId: crypto.randomUUID(),
    traceparent: null,
    occurredAt: new Date().toISOString(),
    data: {
      gateway: 'MOCK_STRIPE',
      requestRef: id,
      eventId: causationId,
      receiptId: eventId,
      providerId: 'pi_demo',
      kind: 'CAPTURED',
      currency: 'INR',
      amountPaise: '125',
      occurredAt: new Date().toISOString(),
    },
  }
  const value = Buffer.from(JSON.stringify(event))
  expect(inspect({ value, key, offset }).event).toEqual(event)
  expect(inspect({ value, key: null, offset }).code).toBe('INVALID_ROUTE')
  for (const bad of [
    null,
    Buffer.from([255]),
    Buffer.from('{'),
    Buffer.from(JSON.stringify({ ...event, schemaVersion: 2 })),
    Buffer.from(JSON.stringify({ ...event, producer: 'payments' })),
  ]) {
    expect(inspect({ value: bad, key, offset })).toMatchObject({
      event: null,
      paymentId: id,
      code: 'INVALID_PAYLOAD',
    })
  }
})
