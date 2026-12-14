import { z } from 'zod'
export const appName = z.string().regex(/^[a-z][a-z0-9-]{0,62}$/)
export const configSchema = z.object({
  NODE_ENV: z.enum(['development', 'test', 'production']),
  SERVICE_NAME: appName,
  PORT: z
    .string()
    .regex(/^[1-9]\d{0,4}$/)
    .transform(Number)
    .pipe(z.int().max(65535)),
  LOG_LEVEL: z
    .enum(['silent', 'error', 'warn', 'info', 'debug'])
    .default('info'),
  DATABASE_URL: z
    .url({ protocol: /^postgres(ql)?$/ })
    .refine((value) => {
      const parsed = URL.parse(value)
      return !!parsed?.hostname && parsed.pathname.length > 1
    })
    .optional(),
  KAFKA_BROKERS: z
    .string()
    .regex(/^[\w.-]+:\d{1,5}(,[\w.-]+:\d{1,5})*$/)
    .transform((s) => s.split(','))
    .refine((list) =>
      list.every(
        (b) => Number(b.split(':')[1]) > 0 && Number(b.split(':')[1]) <= 65535,
      ),
    )
    .optional(),
})
/** @param {unknown} env */
export function configuration(env, { database = false, kafka = false } = {}) {
  const parsed = configSchema.safeParse(env)
  if (!parsed.success)
    throw new Error(
      'Invalid configuration: ' +
        [...new Set(parsed.error.issues.map((i) => i.path.join('.')))].join(
          ', ',
        ),
    )
  if (database && !parsed.data.DATABASE_URL)
    throw new Error('Missing DATABASE_URL')
  if (kafka && !parsed.data.KAFKA_BROKERS)
    throw new Error('Missing KAFKA_BROKERS')
  return Object.freeze(parsed.data)
}

export const envelope = z
  .object({
    eventId: z.uuid(),
    type: z.string().regex(/^[A-Za-z][A-Za-z0-9.]{0,99}$/),
    schemaVersion: z.literal(1),
    producer: appName,
    aggregateType: z.string().min(1).max(64),
    aggregateId: z.string().min(1).max(128),
    sequence: z.int().positive(),
    occurredAt: z.iso.datetime(),
    correlationId: z.uuid(),
    causationId: z.uuid().nullable(),
    traceparent: z
      .string()
      .regex(/^00-[a-f0-9]{32}-[a-f0-9]{16}-[a-f0-9]{2}$/)
      .nullable(),
    data: z.record(z.string(), z.json()),
  })
  .catchall(z.json())

/** @typedef {z.infer<typeof envelope>} Event */
/** @template {z.ZodObject} T @param {string} type @param {T} payload */
export function eventContract(type, payload) {
  return envelope.extend({ type: z.literal(type), data: payload })
}
