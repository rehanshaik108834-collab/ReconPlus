import { randomUUID } from 'node:crypto'
import { expect, test, vi } from 'vitest'
import { admit } from '../../apps/payments/src/store.js'

/** @param {import('vitest').Mock} query */
function checkout(query) {
  const db = /** @type {import('pg').Pool} */ (
    /** @type {unknown} */ ({ query })
  )
  return (/** @type {string} */ orderRef, merchant = 'demo') =>
    admit(
      db,
      { merchant, key: randomUUID(), correlationId: randomUUID() },
      {
        orderRef,
        gateway: 'MOCK_RAZORPAY',
        currency: 'INR',
        amountPaise: '120000',
      },
      {
        MOCK_RAZORPAY: {
          policy_id: 'upi-demo-v1',
          fee_bps: 200,
          tax_bps: 1800,
        },
      },
    )
}

test('checkout statements are bounded and scoped to a merchant', async () => {
  /** @type {string[][]} */
  const groups = []
  const query = vi.fn(async ({ name, values }) => {
    if (name === 'admit-checkout') {
      groups.push([values[0].data.merchantId])
      return { rows: [{ response: values[4] }] }
    }
    /** @type {{payload:{data:{merchantId:string}},response:unknown}[]} */
    const items = JSON.parse(values[0])
    groups.push(items.map((item) => item.payload.data.merchantId))
    return {
      rows: items.map((item) => ({
        response: item.response,
      })),
    }
  })
  const submit = checkout(query)
  await Promise.all([
    ...Array.from({ length: 10 }, (_, i) => submit('demo-' + i)),
    submit('other-order', 'other'),
  ])
  expect(groups).toEqual([Array(8).fill('demo'), ['demo', 'demo'], ['other']])
})

test('a known rollback isolates a conflicting checkout from its neighbors', async () => {
  const rejected = Object.assign(new Error('conflict'), { code: 'RP001' })
  const query = vi.fn(async ({ name, values }) => {
    if (name === 'admit-checkouts' || values[0].data.orderRef === 'conflict')
      throw rejected
    return { rows: [{ response: values[4] }] }
  })
  const submit = checkout(query)
  const [ok, bad] = await Promise.allSettled([
    submit('first'),
    submit('conflict'),
  ])
  expect(ok.status).toBe('fulfilled')
  expect(bad).toEqual({ status: 'rejected', reason: rejected })
  expect(query).toHaveBeenCalledTimes(3)
})

test('uncertain checkout outcomes never trigger an automatic retry', async () => {
  const connection = Object.assign(new Error('lost response'), {
    code: 'ECONNRESET',
  })
  const query = vi.fn().mockRejectedValue(connection)
  const submit = checkout(query)
  const outcomes = await Promise.allSettled([submit('one'), submit('two')])
  expect(query).toHaveBeenCalledTimes(1)
  for (const outcome of outcomes)
    expect(outcome).toEqual({ status: 'rejected', reason: connection })
})
