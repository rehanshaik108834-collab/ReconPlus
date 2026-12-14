import { z } from 'zod'
export const problem = z.object({
  type: z.string().startsWith('urn:reconplus:'),
  title: z.string().min(1),
  status: z.int().min(400).max(599),
  code: z.string().regex(/^[A-Z_]+$/),
  requestId: z.uuid(),
  retryable: z.boolean(),
})
export const live = z.object({ live: z.literal(true) })
export const ready = z.object({ ready: z.boolean() })

/** @param {string} description @param {z.ZodObject} schema */
function response(description, schema) {
  return {
    description,
    content: { 'application/json': { schema: z.toJSONSchema(schema) } },
  }
}
export const openapi = {
  openapi: '3.1.0',
  info: { title: 'ReconPlus shared HTTP contracts', version: '1.0.0' },
  paths: {
    '/health/live': {
      get: {
        operationId: 'liveness',
        responses: { 200: response('Process running', live) },
      },
    },
    '/health/ready': {
      get: {
        operationId: 'readiness',
        responses: {
          200: response('Ready', ready),
          503: response('Draining or dependency unavailable', ready),
        },
      },
    },
  },
  components: {
    schemas: {
      Problem: z.toJSONSchema(problem),
      Paise: {
        type: 'string',
        pattern: '^(0|[1-9][0-9]{0,18})$',
        description:
          'Unsigned INR paise bounded by signed BIGINT. Validate with parsePaise.',
      },
    },
    responses: {
      Problem: {
        description: 'Request failed',
        content: {
          'application/problem+json': {
            schema: { $ref: '#/components/schemas/Problem' },
          },
        },
      },
    },
    parameters: {
      IdempotencyKey: {
        in: 'header',
        name: 'Idempotency-Key',
        required: true,
        schema: { type: 'string', minLength: 1, maxLength: 128 },
      },
    },
  },
}
