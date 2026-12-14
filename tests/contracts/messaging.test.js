import { expect, test, vi } from 'vitest'
import { fixtures } from '@reconplus/test-fixtures/index.js'
import {
  durableBatches,
  publisher,
  subscriber,
} from '@reconplus/messaging/kafka.js'
import { backoff } from '@reconplus/messaging/delivery.js'

const event = {
  eventId: crypto.randomUUID(),
  schemaVersion: /** @type {const} */ (1),
  type: 'Probe',
  aggregateId: 'one',
  aggregateType: 'test',
  sequence: 1,
  producer: 'test',
  correlationId: crypto.randomUUID(),
  causationId: null,
  traceparent: null,
  occurredAt: new Date().toISOString(),
  data: {},
}
const delivery = {
  topic: 'test',
  partition: 0,
  message: {
    key: Buffer.from('one'),
    value: Buffer.from(JSON.stringify(event)),
    offset: '9007199254740993',
  },
}
function batchInput() {
  return {
    batch: {
      topic: 'test',
      partition: 0,
      messages: [
        delivery.message,
        { ...delivery.message, offset: '9007199254740994' },
      ],
    },
    isStale: vi.fn(() => false),
    resolveOffset: vi.fn(),
  }
}
test('durable batches resolve only persisted messages and flush offsets together', async () => {
  const commitOffsets = vi.fn(),
    persist = vi.fn(),
    input = batchInput()
  const batches = durableBatches({ commitOffsets }, persist, vi.fn())
  await batches.eachBatch(input)
  expect(input.resolveOffset.mock.calls).toEqual([
    ['9007199254740993'],
    ['9007199254740994'],
  ])
  expect(persist).toHaveBeenCalledBefore(input.resolveOffset)
  expect(commitOffsets).not.toHaveBeenCalled()
  await batches.flush()
  await batches.flush()
  expect(commitOffsets).toHaveBeenCalledTimes(1)
})
test.each(['commit', 'database', 'revocation'])(
  'batch safety on %s',
  async (mode) => {
    const commitOffsets = vi.fn(),
      persist = vi.fn(),
      failure = vi.fn(),
      input = batchInput()
    const batches = durableBatches({ commitOffsets }, persist, failure)
    if (mode === 'revocation') {
      persist.mockImplementation(() => input.isStale.mockReturnValue(true))
      await batches.eachBatch(input)
      await batches.flush()
      expect(input.resolveOffset).not.toHaveBeenCalled()
      expect(commitOffsets).not.toHaveBeenCalled()
      return
    }
    if (mode === 'database') {
      persist
        .mockResolvedValueOnce(undefined)
        .mockRejectedValueOnce(Error('database'))
      await expect(batches.eachBatch(input)).rejects.toThrow('database')
      expect(input.resolveOffset).toHaveBeenCalledTimes(1)
      await batches.flush()
      expect(commitOffsets).not.toHaveBeenCalled()
    } else {
      await batches.eachBatch(input)
      commitOffsets.mockRejectedValue(Error('commit'))
      await expect(batches.flush()).rejects.toThrow('commit')
    }
    expect(failure).toHaveBeenCalledTimes(1)
    await expect(batches.eachBatch(input)).rejects.toThrow('restart')
  },
)
test('retry jitter is seeded, bounded and capped', () => {
  const a = fixtures(),
    b = fixtures()
  for (let i = 1; i <= 50; i++) {
    const delay = backoff(i, a.random)
    const base = [1000, 4000][i - 1] ?? 16000
    expect(delay).toBe(backoff(i, b.random))
    expect(delay).toBeGreaterThanOrEqual(base * 0.8)
    expect(delay).toBeLessThanOrEqual(base * 1.2)
  }
  expect(() => backoff(0)).toThrow()
})
test('await acknowledgment and preserve 64 bit offsets after persistence', async () => {
  const send = vi.fn().mockRejectedValue(new Error('offline'))
  await expect(
    publisher({ send })({ event, topic: 'test', key: 'one' }),
  ).rejects.toThrow('offline')
  const commitOffsets = vi.fn(),
    persist = vi.fn()
  await subscriber({ commitOffsets }, persist, vi.fn())(delivery)
  expect(persist).toHaveBeenCalledBefore(commitOffsets)
  expect(commitOffsets).toHaveBeenCalledWith([
    { topic: 'test', partition: 0, offset: '9007199254740994' },
  ])
})
test.each(['invalid', 'null', 'database', 'commit'])(
  'fail closed on %s',
  async (mode) => {
    const commitOffsets = vi.fn(),
      persist = vi.fn(),
      failure = vi.fn()
    if (mode === 'database') persist.mockRejectedValue(new Error('database'))
    if (mode === 'commit') commitOffsets.mockRejectedValue(new Error('commit'))
    const handle = subscriber({ commitOffsets }, persist, failure)
    const value =
      mode === 'invalid'
        ? Buffer.from('bad')
        : mode === 'null'
          ? null
          : delivery.message.value
    await expect(
      handle({ ...delivery, message: { ...delivery.message, value } }),
    ).rejects.toThrow()
    await expect(handle(delivery)).rejects.toThrow('restart')
    expect(failure).toHaveBeenCalledOnce()
    expect(commitOffsets).toHaveBeenCalledTimes(mode === 'commit' ? 1 : 0)
  },
)
