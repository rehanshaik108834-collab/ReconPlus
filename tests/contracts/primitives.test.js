import { test, expect } from 'vitest'
import fc from 'fast-check'
import {
  parsePaise,
  feePaise,
  MAX_PAISE,
  formatINR,
} from '@reconplus/money/index.js'
import { sign, verify } from '@reconplus/contracts/signatures.js'
import {
  configuration,
  envelope,
  eventContract,
} from '@reconplus/contracts/index.js'
import { fixtures } from '@reconplus/test-fixtures/index.js'
import { z } from 'zod'

test('integer fees round half up across BIGINT range', () => {
  fc.assert(
    fc.property(
      fc.bigInt({ min: 1n, max: MAX_PAISE }),
      fc.integer({ min: 0, max: 10000 }),
      (n, bps) => {
        expect(parsePaise(String(n))).toBe(n)
        const error = feePaise(n, bps) * 10000n - n * BigInt(bps)
        return error <= 5000n && error > -5000n
      },
    ),
    { seed: 42 },
  )
  expect(feePaise(25n, 200)).toBe(1n)
  expect(formatINR(-123456789n)).toBe('-₹12,34,567.89')
  expect(parsePaise('-100', { signed: true })).toBe(-100n)
  expect(() => feePaise(1n, 0.5)).toThrow()
})
test.each([
  '01',
  '0',
  '-1',
  '-0',
  '1.5',
  '1e3',
  '9223372036854775808',
  1,
  null,
])('reject invalid amount %s', (v) => expect(() => parsePaise(v)).toThrow())
test('signed bytes, timestamp boundaries and key rotation', () => {
  const clock = fixtures()
  const timestamp = clock.now() / 1000
  const body = Buffer.from('{ "test": true }')
  const key = Buffer.alloc(32, 7)
  const keys = new Map([
    ['old', key],
    ['new', Buffer.alloc(32)],
  ])
  const headers = {
    signature: sign(body, timestamp, key),
    timestamp: String(timestamp),
    keyId: 'old',
  }
  expect(verify(body, headers, keys, clock.now())).toBe(true)
  expect(verify(Buffer.from('{"test":true}'), headers, keys, clock.now())).toBe(
    false,
  )
  for (const override of [
    { keyId: 'new' },
    { signature: 'aa' },
    { timestamp: 'NaN' },
    { keyId: 'missing' },
  ])
    expect(verify(body, { ...headers, ...override }, keys, clock.now())).toBe(
      false,
    )
  clock.advance(301000)
  expect(verify(body, headers, keys, clock.now())).toBe(false)
})
test('configuration validates required connections without leaking credentials', () => {
  const env = {
    NODE_ENV: 'test',
    SERVICE_NAME: 'test',
    PORT: '4001',
    KAFKA_BROKERS: 'redpanda:9092',
  }
  expect(configuration(env, { kafka: true }).PORT).toBe(4001)
  expect(() =>
    configuration({ ...env, DATABASE_URL: 'postgres:bad' }),
  ).toThrow()
  expect(
    configuration(
      { ...env, DATABASE_URL: 'postgres://localhost/example' },
      { database: true },
    ).PORT,
  ).toBe(4001)
  expect(() => configuration(env, { database: true })).toThrow('DATABASE_URL')
  expect(() => configuration({ ...env, DATABASE_URL: 'secret' })).toThrow(
    /^Invalid configuration: DATABASE_URL$/,
  )
  expect(() => configuration({ ...env, PORT: '65536' })).toThrow()
  expect(() => configuration({ ...env, KAFKA_BROKERS: 'host:0' })).toThrow()
})
test('versioned contract checks payload and permits additive fields', () => {
  const event = {
    eventId: crypto.randomUUID(),
    type: 'Probe',
    schemaVersion: 1,
    producer: 'tests',
    aggregateType: 'test',
    aggregateId: '1',
    sequence: 1,
    occurredAt: new Date().toISOString(),
    correlationId: crypto.randomUUID(),
    causationId: null,
    traceparent: null,
    data: { value: 'a' },
    other: true,
  }
  const contract = eventContract('Probe', z.object({ value: z.string() }))
  expect(contract.parse(event).other).toBe(true)
  expect(contract.safeParse({ ...event, data: {} }).success).toBe(false)
  expect(envelope.safeParse({ ...event, schemaVersion: 2 }).success).toBe(false)
})
