import { z } from 'zod'
import { envelope } from './index.js'
import { charge, ref } from './provider.js'
import { feePaise, parsePaise } from '@reconplus/money/index.js'

export const ledgerTopic = 'reconplus.ledger.v1'
export const controlQuery = z.strictObject({
  asOf: z.iso.datetime(),
  after: ref.optional(),
  paymentId: ref.optional(),
})
export const controlPage = z.object({
  items: z
    .array(
      z.object({
        paymentId: ref,
        gateway: charge.shape.gateway,
        providerId: z.string().min(1),
        grossPaise: charge.shape.amountPaise,
        refunds: z.array(
          z.object({
            refundId: ref,
            providerId: z.string().min(1),
            amountPaise: charge.shape.amountPaise,
          }),
        ),
        feePaise: z.string().regex(/^\d+$/),
        taxPaise: z.string().regex(/^\d+$/),
      }),
    )
    .max(100),
})
const rates = z.object({
  feeBps: z.int().min(0).max(10000),
  taxBps: z.int().min(0).max(10000),
  rounding: z.literal('HALF_UP'),
})
const component = z.union([z.literal('0'), charge.shape.amountPaise])
const data = z
  .object({
    paymentId: ref,
    orderId: ref,
    orderRef: charge.shape.orderRef,
    merchantId: z.string().min(1).max(128),
    gateway: charge.shape.gateway,
    providerId: z
      .string()
      .regex(/^[a-zA-Z0-9_-]{1,128}$/)
      .nullable(),
    currency: z.literal('INR'),
    amountPaise: charge.shape.amountPaise,
    status: z.enum(['CREATED', 'PENDING', 'CAPTURED', 'FAILED']),
    feePolicyId: z.string().min(1).max(128),
    rates: rates.optional(),
    expectedFeePaise: component,
    expectedTaxPaise: component,
  })
  .catchall(z.json())
const steps = {
  CREATED: ['AttemptCreated', 1],
  PENDING: ['Pending', 2],
  CAPTURED: ['Captured', 3],
  FAILED: ['Failed', 3],
}
// Pre-ledger events stored only the policy ID. These two policies were seeded in 0001_checkout.
const legacy = {
  feeBps: 200,
  taxBps: 1800,
  rounding: /** @type {const} */ ('HALF_UP'),
}
/** @param {z.infer<typeof data>} input */
export function snapshot(input) {
  const initial =
    input.gateway === 'MOCK_RAZORPAY' ? 'upi-demo-v1' : 'card-demo-v1'
  if (input.feePolicyId === initial) return legacy
  if (['upi-demo-v1', 'card-demo-v1'].includes(input.feePolicyId))
    return undefined
  return input.rates
}
export const paymentEvent = envelope
  .extend({
    producer: z.literal('payments'),
    aggregateType: z.literal('attempt'),
    aggregateId: ref,
    data,
    occurredAt: z.iso.datetime({ precision: 3 }),
  })
  .refine(({ type, sequence, aggregateId, data: d }) => {
    const [name, version] = steps[d.status]
    if (name !== type || sequence !== version || aggregateId !== d.paymentId)
      return false
    if ((d.status === 'CAPTURED' || d.status === 'FAILED') && !d.providerId)
      return false
    const policy = snapshot(d)
    // Zod can continue object refinements after a failed field check.
    if (
      !policy ||
      !rates.safeParse(policy).success ||
      !charge.shape.amountPaise.safeParse(d.amountPaise).success
    )
      return false
    if (
      d.rates &&
      (d.rates.feeBps !== policy.feeBps || d.rates.taxBps !== policy.taxBps)
    )
      return false
    const fee = feePaise(parsePaise(d.amountPaise), policy.feeBps)
    const tax = feePaise(fee, policy.taxBps)
    return (
      fee.toString() === d.expectedFeePaise &&
      tax.toString() === d.expectedTaxPaise &&
      fee + tax <= BigInt(d.amountPaise)
    )
  })
/** @typedef {z.infer<typeof paymentEvent>} PaymentEvent */
export const refundState = z.enum([
  'REQUESTED',
  'PENDING',
  'SUCCEEDED',
  'FAILED',
])
export const refundSteps = {
  REQUESTED: { name: 'RefundRequested', version: 1, from: null },
  PENDING: { name: 'RefundPending', version: 2, from: 'REQUESTED' },
  SUCCEEDED: { name: 'RefundSucceeded', version: 3, from: 'PENDING' },
  FAILED: { name: 'RefundFailed', version: 3, from: 'PENDING' },
}
export const refundEvent = envelope
  .extend({
    producer: z.literal('payments'),
    aggregateType: z.literal('attempt'),
    aggregateId: ref,
    sequence: z.int().min(4),
    occurredAt: z.iso.datetime({ precision: 3 }),
    data: z.strictObject({
      paymentId: ref,
      orderId: ref,
      orderRef: charge.shape.orderRef,
      merchantId: z.string().min(1).max(128),
      gateway: charge.shape.gateway,
      chargeProviderId: z.string().regex(/^[a-zA-Z0-9_-]{1,128}$/),
      providerId: z
        .string()
        .regex(/^[a-zA-Z0-9_-]{1,128}$/)
        .nullable(),
      amountPaise: charge.shape.amountPaise,
      currency: charge.shape.currency,
      refundId: ref,
      refundRef: charge.shape.orderRef,
      status: refundState,
      refundVersion: z.int(),
      signedGrossPaise: z.string(),
    }),
  })
  .refine(({ type, aggregateId, sequence, data: d }) => {
    const { name, version } = refundSteps[d.status]
    return (
      name === type &&
      sequence >= 3 + version &&
      d.paymentId === aggregateId &&
      version === d.refundVersion &&
      (version === 3
        ? !!d.providerId && d.providerId !== d.chargeProviderId
        : d.providerId === null) &&
      d.signedGrossPaise ===
        (d.status === 'SUCCEEDED' ? '-' + d.amountPaise : '0')
    )
  })
export const movementEvent = z.union([paymentEvent, refundEvent])
/** @typedef {z.infer<typeof refundEvent>} RefundEvent */
