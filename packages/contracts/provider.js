import { z } from 'zod'
import { MAX_PAISE } from '@reconplus/money/index.js'
export const ref = z.uuid().toLowerCase()
const amount = z
  .string()
  .regex(/^[1-9]\d{0,18}$/)
  .refine((s) => s.length < 19 || s <= String(MAX_PAISE))
export const gateway = z.enum(['MOCK_RAZORPAY', 'MOCK_STRIPE'])
export const charge = z.strictObject({
  requestRef: ref,
  orderRef: z.string().regex(/^[A-Za-z0-9._:-]{1,64}$/),
  gateway,
  amountPaise: amount,
  currency: z.literal('INR'),
  scenarioId: ref.optional(),
})
export const operation = charge.extend({
  method: z.enum(['UPI', 'CARD']),
  providerId: z.string(),
  status: z.enum(['CAPTURED', 'FAILED']),
  observedAt: z.iso.datetime(),
})
export const refund = charge.extend({
  chargeProviderId: z.string().regex(/^[a-zA-Z0-9_-]{1,128}$/),
})
export const refundOperation = operation.extend({
  chargeProviderId: refund.shape.chargeProviderId,
  providerId: refund.shape.chargeProviderId,
  status: z.enum(['SUCCEEDED', 'FAILED']),
})
export const providerResult = z.union([operation, refundOperation])
