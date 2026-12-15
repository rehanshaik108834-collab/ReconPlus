import { z } from 'zod'
import { charge, refund, ref, gateway } from './provider.js'
import { envelope } from './index.js'

export const chargeWebhook = z.strictObject({
  eventId: ref,
  requestRef: ref,
  gateway,
  providerId: z
    .string()
    .min(1)
    .max(128)
    .regex(/^[a-zA-Z0-9_-]+$/),
  kind: z.enum(['CAPTURED', 'FAILED', 'PENDING']),
  amountPaise: charge.shape.amountPaise,
  currency: z.literal('INR'),
  occurredAt: z.iso.datetime(),
})
export const refundWebhook = chargeWebhook.extend({
  chargeProviderId: refund.shape.chargeProviderId,
  kind: z.enum(['REFUND_SUCCEEDED', 'REFUND_FAILED', 'REFUND_PENDING']),
})
export const webhook = z.union([chargeWebhook, refundWebhook])
export const verified = envelope.extend({
  type: z.literal('WebhookVerified'),
  data: z.union([
    chargeWebhook.extend({ receiptId: ref }),
    refundWebhook.extend({ receiptId: ref }),
  ]),
})
export const webhookTopic = 'reconplus.webhooks.v1'
export const paymentTopic = 'reconplus.payments.v1'
/** @typedef {z.infer<typeof webhook>} Webhook */
