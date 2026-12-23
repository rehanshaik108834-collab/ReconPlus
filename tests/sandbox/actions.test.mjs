import { randomUUID } from 'node:crypto'
import { it, expect, vi } from 'vitest'
import { guestActions } from '../../infra/sandbox/actions.mjs'
it('limits concurrent reservations and never spends a second slot on retry', async () => {
  const send = vi.fn(async () => ({
    status: 202,
    body: { paymentId: randomUUID() },
  }))
  const actions = guestActions(send)
  const key = randomUUID()
  const [a, b] = await Promise.all([actions.submit(key), actions.submit(key)])
  expect(a).toEqual(b)
  expect(send).toHaveBeenCalledOnce()
  const results = await Promise.all(
    Array.from({ length: 6 }, () => actions.submit(randomUUID())),
  )
  expect(results.map((x) => x.status)).toEqual([202, 202, 202, 202, 429, 429])
  expect(actions.remaining()).toBe(0)
  expect(await actions.submit(key)).toEqual(a)
})
it('retries uncertain requests with the same merchant key', async () => {
  const send = vi
    .fn()
    .mockRejectedValueOnce(Error('timeout'))
    .mockResolvedValue({ status: 202, body: { paymentId: randomUUID() } })
  const key = randomUUID()
  const actions = guestActions(send)
  await expect(actions.submit(key)).rejects.toThrow()
  await actions.submit(key)
  expect(send.mock.calls[0]).toEqual(send.mock.calls[1])
  expect(actions.remaining()).toBe(4)
})
it('only refunds a verified owned capture once, even with different request keys', async () => {
  const id = randomUUID()
  const send = vi
    .fn()
    .mockResolvedValueOnce({ status: 202, body: { paymentId: id } })
  const actions = guestActions(send)
  expect((await actions.submit(randomUUID(), id)).status).toBe(403)
  await actions.submit(randomUUID())
  const sale = send.mock.calls[0][1]
  expect(sale.amountPaise).toBe('120000')
  send.mockResolvedValueOnce({
    status: 200,
    body: { ...sale, status: 'PENDING' },
  })
  expect((await actions.submit(randomUUID(), id)).status).toBe(409)
  send
    .mockResolvedValueOnce({
      status: 200,
      etag: '"3-0"',
      body: { ...sale, refundablePaise: '120000', status: 'CAPTURED' },
    })
    .mockResolvedValue({ status: 202, body: {} })
  const result = await Promise.all([
    actions.submit(randomUUID(), id),
    actions.submit(randomUUID(), id),
  ])
  expect(result.map((x) => x.status)).toEqual([202, 202])
  expect(send).toHaveBeenCalledTimes(4)
  expect(send.mock.calls[3][3]).toBe('"3-0"')
  expect(actions.refundable(id)).toBe(false)
})
