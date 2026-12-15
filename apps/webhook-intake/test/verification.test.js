import request from 'supertest'
import { test, expect, vi } from 'vitest'
import { sign } from '@reconplus/contracts/signatures.js'
import { logger } from '@reconplus/observability/index.js'
import { lifecycle } from '@reconplus/observability/lifecycle.js'
import { createApp } from '../src/http.js'
import { classify } from '../../payments/src/observations.js'

const key = Buffer.alloc(32, 3),
  gateway = 'MOCK_RAZORPAY'
const keys = new Map([
  [
    gateway,
    new Map([
      ['current', key],
      ['previous', Buffer.alloc(32, 5)],
    ]),
  ],
])
const payload = {
  gateway,
  eventId: crypto.randomUUID(),
  requestRef: crypto.randomUUID(),
  providerId: 'pay_mock',
  amountPaise: '100',
  currency: /** @type {const} */ ('INR'),
  kind: /** @type {const} */ ('CAPTURED'),
  occurredAt: new Date().toISOString(),
}
const raw = JSON.stringify(payload, null, 2)
function fixture() {
  const save = vi
    .fn()
    .mockResolvedValue({ receiptId: crypto.randomUUID(), conflict: false })
  const app = createApp({
    save,
    life: lifecycle([]),
    keys,
    log: logger('tests', 'silent'),
  })
  function post({
    body = raw,
    signed = '',
    keyId = 'current',
    gatewayName = gateway,
    seconds = 0,
    secret = key,
  } = {}) {
    const ts = Math.floor(Date.now() / 1000) + seconds
    return request(app)
      .post('/api/v1/webhooks/' + gatewayName)
      .type('application/json')
      .set('x-signature', sign(Buffer.from(signed || body), ts, secret))
      .set('x-key-id', keyId)
      .set('x-timestamp', String(ts))
      .send(body)
  }
  return { post, save }
}
test('signed raw bytes survive unchanged and configured keys overlap', async () => {
  const { post, save } = fixture()
  await post({}).expect(200)
  expect(save.mock.calls[0][0].body.equals(Buffer.from(raw))).toBe(true)
  await post({ keyId: 'previous', secret: Buffer.alloc(32, 5) }).expect(200)
})
test('reject altered bytes, bad credentials and old or future deliveries before storage', async () => {
  const { post, save } = fixture()
  for (const change of [
    { signed: JSON.stringify(payload) },
    { keyId: 'missing' },
    { seconds: -310 },
    { seconds: 310 },
    { gatewayName: 'MOCK_STRIPE' },
    { secret: Buffer.alloc(32) },
  ])
    await post(change).expect(401)
  expect(save).not.toHaveBeenCalled()
})
test('reject invalid signed JSON, unsupported currency, route mismatches and oversized input', async () => {
  const { post, save } = fixture()
  await post({ body: '{' }).expect(400)
  await post({ body: raw.replace('INR', 'USD') }).expect(422)
  await post({ body: raw.replace(gateway, 'MOCK_STRIPE') }).expect(422)
  await post({ body: 'a'.repeat(16385) }).expect(413)
  expect(save).not.toHaveBeenCalled()
})
test('no success on ambiguous database commit or event ID conflict', async () => {
  const { post, save } = fixture()
  save
    .mockRejectedValueOnce(new Error('secret'))
    .mockResolvedValueOnce({ conflict: true })
  const failed = await post().expect(503)
  expect(failed.text).not.toContain('secret')
  await post().expect(409)
})
test('terminal state and provider identity are guarded', () => {
  const row = {
    gateway,
    provider_id: null,
    status: 'PENDING',
    amount_paise: '100',
    currency: 'INR',
    provider_status: null,
    review_reason: null,
  }
  const callback = {
    ...payload,
    gateway: /** @type {const} */ ('MOCK_RAZORPAY'),
  }
  expect(classify(row, callback)).toBe('APPLIED')
  expect(classify(undefined, callback)).toBe('UNKNOWN_REFERENCE')
  expect(classify({ ...row, status: 'CREATED' }, callback)).toBe(
    'BEFORE_DISPATCH',
  )
  expect(classify({ ...row, status: 'CAPTURED' }, callback)).toBe(
    'ALREADY_APPLIED',
  )
  expect(classify({ ...row, status: 'FAILED' }, callback)).toBe(
    'TERMINAL_CONFLICT',
  )
  expect(
    classify({ ...row, status: 'CAPTURED' }, { ...callback, kind: 'PENDING' }),
  ).toBe('NO_CHANGE')
  for (const delta of [
    { gateway: 'MOCK_STRIPE' },
    { amount_paise: '101' },
    { provider_id: 'other' },
    { currency: 'USD' },
  ])
    expect(classify({ ...row, ...delta }, callback)).toBe('EVIDENCE_CONFLICT')
})
