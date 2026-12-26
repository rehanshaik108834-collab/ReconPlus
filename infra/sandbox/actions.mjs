import { randomUUID } from 'node:crypto'

export function guestActions(send, limit = 5) {
  const attempts = new Map()
  const owned = new Map()
  const receipts = new Map()
  const refunds = new Map()
  const denied = (status) => ({ status, body: {} })
  return {
    receipts: () =>
      Array.from(receipts.values(), (r) => ({
        paymentId: r.paymentId,
        orderRef: r.orderRef,
        method: r.method,
        confirmation: r.confirmation,
        items: r.items,
        amountPaise: r.amountPaise,
        retriedAs: r.retriedAs,
        retryStarted: !!r.retryKey,
      })),
    remaining: () => limit - attempts.size,
    refundable: (id) => owned.has(id) && !refunds.get(id)?.result,
    async submit(key, id, cart) {
      if (!/^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/.test(key ?? ''))
        return denied(400)
      if (id && !owned.has(id)) return denied(403)
      const prior = cart?.retry && receipts.get(cart.retry)
      if (cart?.retry && (!prior || prior.method !== 'decline'))
        return denied(403)
      const signature = JSON.stringify(cart)
      const records = id ? refunds : attempts
      const index = id || key
      let record = records.get(index)
      if (record && record.signature !== signature) return denied(409)
      if (!record && prior?.retryKey && prior.retryKey !== key)
        return denied(409)
      if (!record) {
        if (!id && attempts.size >= limit) return denied(429)
        // Reserve synchronously. Reuse the merchant key even after an ambiguous timeout.
        record = { key: randomUUID(), signature }
        if (prior) prior.retryKey = key
        records.set(index, record)
      }
      if (record.result) return record.result
      if (record.pending) return record.pending
      const execute = async () => {
        const orderRef =
          prior?.orderRef ??
          (cart?.method === 'decline'
            ? 'PRESS-D-'
            : cart?.confirmation
              ? 'PRESS-' + cart.confirmation + '-'
              : cart
                ? 'PRESS-'
                : 'VISIT-') + record.key
        if (prior && !record.orderId) {
          const detail = await send('/payments/' + cart.retry)
          if (
            detail.status !== 200 ||
            detail.body.orderRef !== orderRef ||
            detail.body.status !== 'FAILED' ||
            !detail.body.orderId
          ) {
            if (detail.status === 200) {
              attempts.delete(key)
              delete prior.retryKey
            }
            return denied(detail.status === 200 ? 409 : 503)
          }
          record.orderId = detail.body.orderId
        }
        const payment = id ? owned.get(id) : null
        if (id && !record.etag) {
          const detail = await send('/payments/' + id)
          if (
            detail.status !== 200 ||
            detail.body.orderRef !== payment.orderRef ||
            detail.body.status !== 'CAPTURED' ||
            detail.body.refundablePaise !== payment.amountPaise ||
            !detail.etag
          )
            return denied(409)
          record.etag = detail.etag
        }
        const input = id
          ? {
              refundRef: 'RETURN-' + record.key,
              reason: 'Simulated order return',
              amountPaise: payment.amountPaise,
            }
          : {
              orderRef,
              amountPaise: prior?.amountPaise ?? cart?.amountPaise ?? '120000',
              currency: 'INR',
              gateway:
                cart && !prior && cart.method !== 'upi'
                  ? 'MOCK_STRIPE'
                  : 'MOCK_RAZORPAY',
            }
        const reply = await send(
          prior
            ? '/orders/' + record.orderId + '/attempts'
            : id
              ? '/payments/' + id + '/refunds'
              : '/payments',
          prior
            ? { priorPaymentId: cart.retry, gateway: input.gateway }
            : input,
          record.key,
          record.etag,
        )
        if (reply.status !== 202)
          return denied(
            [400, 409, 412, 429].includes(reply.status) ? reply.status : 503,
          )
        const paymentId = id || reply.body.paymentId
        if (!paymentId) throw Error('Missing payment receipt')
        if (!id) owned.set(paymentId, input)
        if (cart) {
          receipts.set(paymentId, {
            paymentId,
            orderRef,
            confirmation: cart.confirmation,
            method: prior ? 'upi' : cart.method,
            items: prior?.items ?? cart.items,
            amountPaise: input.amountPaise,
          })
          if (prior) prior.retriedAs = paymentId
        }
        record.result = { status: 202, body: { paymentId } }
        return record.result
      }
      record.pending = execute()
      try {
        return await record.pending
      } finally {
        record.pending = null
      }
    },
  }
}
