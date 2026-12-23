import { sandboxScope } from '@reconplus/contracts/sandbox.js'
import { z } from 'zod'
import { charge, gateway, ref } from '@reconplus/contracts/provider.js'
import { refundState } from '@reconplus/contracts/payments.js'
import { openapi } from '@reconplus/contracts/http.js'

export const checkout = charge.omit({ requestRef: true, scenarioId: true })
export const retry = z.strictObject({
  gateway,
  priorPaymentId: ref,
})
export const keySchema = z.string().regex(/^[\x21-\x7e]{1,128}$/)
export const state = z.enum(['CREATED', 'PENDING', 'FAILED', 'CAPTURED'])
export const filters = z
  .strictObject({
    sandboxScope,
    gateway: gateway.optional(),
    status: state.or(z.literal('OPEN')).optional(),
    orderRef: checkout.shape.orderRef.optional(),
    search: z.string().trim().min(1).max(128).optional(),
    from: z.iso.datetime().optional(),
    to: z.iso.datetime().optional(),
    cursor: z
      .string()
      .regex(/^[A-Za-z0-9_-]{1,128}$/)
      .optional(),
    limit: z
      .string()
      .regex(/^[1-9]\d?$|^100$/)
      .default('25'),
  })
  .refine((q) => !q.from || !q.to || Date.parse(q.from) < Date.parse(q.to))
export const position = z.tuple([z.iso.datetime(), ref])
export const admission = z.object({
  paymentId: ref,
  orderId: ref,
  status: z.literal('CREATED'),
  statusUrl: z.string(),
})
export const transition = z.object({
  version: z.int(),
  from: state.nullable(),
  to: state,
  occurredAt: z.iso.datetime(),
  eventId: ref,
})
export const summary = checkout.extend({
  paymentId: ref,
  orderId: ref,
  status: state,
  version: z.int(),
  providerId: z.string().nullable(),
  reviewReason: z.string().nullable(),
  createdAt: z.iso.datetime(),
})
export const refundInput = z.strictObject({
  refundRef: checkout.shape.orderRef,
  amountPaise: checkout.shape.amountPaise,
  reason: z
    .string()
    .trim()
    .min(1)
    .max(256)
    .refine((s) => !/[\p{Cc}]/u.test(s)),
})
export const refundAdmission = z.object({
  refundId: ref,
  status: z.literal('REQUESTED'),
  statusUrl: z.string(),
})
const refundSummary = refundInput.omit({ reason: true }).extend({
  refundId: ref,
  status: refundState,
  providerId: z.string().nullable(),
  reviewReason: z.string().nullable(),
})
export const refundDetail = refundSummary.extend({
  paymentId: ref,
  reason: refundInput.shape.reason,
  gateway,
  currency: checkout.shape.currency,
  history: z.array(
    transition.extend({ from: refundState.nullable(), to: refundState }),
  ),
})
export const detail = summary.extend({
  refundSequence: z.string().regex(/^\d+$/),
  history: z.array(transition),
  refundablePaise: z.string().regex(/^\d+$/),
  refunds: z.array(refundSummary),
})
const page = z.object({
  items: z.array(summary),
  nextCursor: z.string().nullable(),
})
/** @typedef {z.infer<typeof checkout>} Checkout */
/** @typedef {z.infer<typeof retry>} Retry */
/** @typedef {z.infer<typeof state>} State */
/** @typedef {z.infer<typeof filters>} Filters */

/** @param {z.ZodType} schema */
const json = (schema) => ({
  'application/json': { schema: z.toJSONSchema(schema, { io: 'input' }) },
})
const pathId = {
  name: 'id',
  in: 'path',
  required: true,
  schema: { type: 'string', format: 'uuid' },
}
const security = [{ merchant: [] }]
const problem = { $ref: '#/components/responses/Problem' }
/** @param {string} operationId @param {z.ZodType} input */
function post(operationId, input) {
  return {
    post: {
      operationId,
      security,
      parameters: [
        { $ref: '#/components/parameters/IdempotencyKey' },
        ...(input !== checkout ? [pathId] : []),
      ],
      requestBody: { required: true, content: json(input) },
      responses: {
        202: {
          description: 'Request admitted',
          headers: { Location: { schema: { type: 'string' } } },
          content: json(input === refundInput ? refundAdmission : admission),
        },
        default: problem,
      },
    },
  }
}
export const paymentSpec = {
  ...openapi,
  info: { title: 'ReconPlus merchant payments', version: '1.0.0' },
  components: {
    ...openapi.components,
    securitySchemes: { merchant: { type: 'http', scheme: 'bearer' } },
  },
  paths: {
    ...openapi.paths,
    '/api/v1/payments': {
      ...post('createPayment', checkout),
      get: {
        operationId: 'listPayments',
        security,
        parameters: Object.entries(filters.shape).map(([name, schema]) => ({
          name,
          in: 'query',
          schema: z.toJSONSchema(schema, { io: 'input' }),
        })),
        responses: {
          200: { description: 'Payment attempts', content: json(page) },
          default: problem,
        },
      },
    },
    '/api/v1/payments/{id}': {
      get: {
        operationId: 'getPayment',
        security,
        parameters: [pathId],
        responses: {
          200: { description: 'Payment with history', content: json(detail) },
          default: problem,
        },
      },
    },
    '/api/v1/payments/{id}/refunds': post('requestRefund', refundInput),
    '/api/v1/refunds/{id}': {
      get: {
        operationId: 'getRefund',
        security,
        parameters: [pathId],
        responses: {
          200: {
            description: 'Refund with history',
            content: json(refundDetail),
          },
          default: problem,
        },
      },
    },
    '/api/v1/orders/{id}/attempts': post('retryPayment', retry),
  },
}
