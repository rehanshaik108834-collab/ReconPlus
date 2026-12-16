import { randomUUID } from 'node:crypto'
import { expect, test } from 'vitest'
import { progressTopic } from '@reconplus/contracts/settlement.js'
import { paymentTopic } from '@reconplus/contracts/webhooks.js'
import { socketIdentity, hash } from '../../apps/ops-api/src/auth.js'
import { hintFor } from '../../apps/ops-api/src/hints.js'
import { burst } from '../../apps/payments/src/bursts.js'

test('socket proof is tied to exactly one session cookie', () => {
  const token = 'a'.repeat(64),
    cookie = 'rp_session=' + token,
    proof = hash('csrf:' + token)
  expect(socketIdentity('another=1; ' + cookie, proof)).toBe(hash(token))
  expect(socketIdentity(cookie + '; ' + cookie, proof)).toBeNull()
  expect(socketIdentity(cookie, hash('csrf:' + 'b'.repeat(64)))).toBeNull()
  expect(socketIdentity(undefined, proof)).toBeNull()
})
test('valid progress hints contain only identity, kind, time and version', () => {
  const id = randomUUID(),
    time = new Date().toISOString()
  const event = {
    type: 'CaseUpdated',
    aggregateId: id,
    aggregateType: 'case',
    producer: 'recon',
    sequence: 2,
    eventId: randomUUID(),
    schemaVersion: 1,
    occurredAt: time,
    causationId: null,
    correlationId: randomUUID(),
    traceparent: null,
    data: { reason: 'private' },
  }
  const bytes = Buffer.from(JSON.stringify(event))
  expect(hintFor(progressTopic, bytes)).toEqual({
    kind: 'case',
    id,
    time,
    version: 2,
  })
  expect(hintFor(paymentTopic, bytes)).toBeNull()
  expect(
    hintFor(
      progressTopic,
      Buffer.from(JSON.stringify({ ...event, producer: 'other' })),
    ),
  ).toBeNull()
  expect(hintFor(progressTopic, Buffer.from('{'))).toBeNull()
  expect(hintFor(progressTopic, null)).toBeNull()
})
test('burst limits and scenario controls stay bounded', () => {
  const valid = { count: 100, scenarioId: randomUUID(), gateway: 'MOCK_STRIPE' }
  expect(burst.parse(valid).holdFirst).toBe(false)
  expect(burst.parse({ ...valid, holdFirst: true, count: 1 }).holdFirst).toBe(
    true,
  )
  for (const bad of [
    { count: 101 },
    { count: 0 },
    { count: '3' },
    { count: 1.1 },
    { scenarioId: 'invalid' },
    { gateway: 'external' },
    { holdFirst: 1 },
    { merchant: 'another' },
  ])
    expect(burst.safeParse({ ...valid, ...bad }).success).toBe(false)
})
