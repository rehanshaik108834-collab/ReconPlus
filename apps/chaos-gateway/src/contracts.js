import { z } from 'zod'
import {
  charge,
  operation,
  refund,
  refundOperation,
  providerResult,
  ref,
} from '@reconplus/contracts/provider.js'
import { webhook } from '@reconplus/contracts/webhooks.js'
export { charge, operation, refund, refundOperation, webhook }
import { openapi } from '@reconplus/contracts/http.js'

const probability = z.int().min(0).max(10000).default(0)
export const scenario = z.strictObject({
  seed: z.int().min(0).max(4294967295),
  failureBps: probability,
  dropBps: probability,
  duplicateCount: z.int().min(0).max(9).default(0),
  delayMs: z.int().min(0).max(3600000).default(0),
  outOfOrder: z.boolean().default(false),
})
export const advance = z.strictObject({
  scenarioId: ref,
  advanceMs: z.int().min(1).max(604800000),
})
export const commandKey = z.string().regex(/^[\x21-\x7e]{1,128}$/)
export const commandResult = z.object({
  jobId: ref,
  scenarioId: ref,
  offsetMs: z.int(),
  status: z.literal('COMPLETED'),
})
export const reference = ref

/** @typedef {z.infer<typeof charge>} Charge */
/** @typedef {z.infer<typeof operation>} Operation */
/** @typedef {z.infer<typeof scenario>} Rules */
/** @typedef {z.infer<typeof advance>} Advance */

/** @param {z.ZodType} schema */
const json = (schema) => ({
  'application/json': { schema: z.toJSONSchema(schema, { io: 'input' }) },
})
const problem = { $ref: '#/components/responses/Problem' }
/** @param {string} operationId @param {z.ZodType} input @param {z.ZodType} result @param {number} status */
function post(operationId, input, result, status) {
  return {
    post: {
      operationId,
      security: [{ bearer: [] }],
      parameters: [{ $ref: '#/components/parameters/IdempotencyKey' }],
      requestBody: { required: true, content: json(input) },
      responses: {
        [status]: { description: 'Accepted', content: json(result) },
        default: problem,
      },
    },
  }
}
export const gatewaySpec = {
  ...openapi,
  info: { title: 'ReconPlus simulator', version: '1.0.0' },
  components: {
    ...openapi.components,
    securitySchemes: { bearer: { type: 'http', scheme: 'bearer' } },
    schemas: {
      ...openapi.components.schemas,
      GatewayCallback: z.toJSONSchema(webhook, { io: 'input' }),
    },
  },
  paths: {
    ...openapi.paths,
    '/internal/v1/refunds': post('refund', refund, refundOperation, 200),
    '/internal/v1/charges': post('charge', charge, operation, 200),
    '/internal/v1/operations/{requestRef}': {
      get: {
        operationId: 'lookup',
        security: [{ bearer: [] }],
        parameters: [
          {
            name: 'requestRef',
            in: 'path',
            required: true,
            schema: { type: 'string', format: 'uuid' },
          },
        ],
        responses: {
          200: { description: 'Stored outcome', content: json(providerResult) },
          default: problem,
        },
      },
    },
    '/api/v1/chaos/scenarios': post(
      'createScenario',
      scenario,
      commandResult,
      202,
    ),
    '/api/v1/chaos/clock': post('advanceClock', advance, commandResult, 202),
  },
}
