import { randomUUID } from 'node:crypto'
import { AsyncLocalStorage } from 'node:async_hooks'
import pino from 'pino'

/** @typedef {{requestId:string,correlationId:string}} Context */
/** @type {AsyncLocalStorage<Context>} */
const storage = new AsyncLocalStorage()
export const currentContext = () => storage.getStore()

/** @param {string} service @param {string} [level] @param {import('pino').DestinationStream} [destination] */
export function logger(service, level = 'info', destination = process.stdout) {
  return pino(
    {
      level,
      hooks: {
        logMethod(args, method) {
          if (args[0] instanceof Error)
            return method.call(this, {}, 'operation failed')
          return method.apply(this, args)
        },
      },
      base: { service },
      mixin: () => ({ ...currentContext() }),
      // Log only operational fields. Never serialize requests, exceptions or payloads.
      formatters: {
        log(fields) {
          return Object.fromEntries(
            Object.entries(fields).filter(
              ([name, v]) =>
                [
                  'requestId',
                  'correlationId',
                  'eventId',
                  'code',
                  'status',
                  'durationMs',
                  'attempt',
                  'component',
                ].includes(name) && ['string', 'number'].includes(typeof v),
            ),
          )
        },
      },
    },
    destination,
  )
}

/** @param {import('pino').Logger} log @returns {import('express').RequestHandler} */
export function requestContext(log) {
  return (req, res, next) => {
    const requestId = randomUUID()
    const supplied = req.get('x-correlation-id') ?? ''
    const correlationId =
      /^[a-f\d]{8}-[a-f\d]{4}-[1-8][a-f\d]{3}-[89ab][a-f\d]{3}-[a-f\d]{12}$/i.test(
        supplied,
      )
        ? supplied
        : requestId
    const ids = { requestId, correlationId }
    res.set({ 'x-request-id': requestId, 'x-correlation-id': correlationId })
    const start = performance.now()
    storage.run(ids, () => {
      res.once('finish', () =>
        log.info(
          {
            ...ids,
            status: res.statusCode,
            durationMs: performance.now() - start,
          },
          'request completed',
        ),
      )
      next()
    })
  }
}

const problems = {
  MALFORMED: [400, 'Malformed request'],
  UNAUTHORIZED: [401, 'Invalid credentials'],
  FORBIDDEN: [403, 'Access denied'],
  NOT_FOUND: [404, 'Resource not found'],
  CONFLICT: [409, 'Request conflict'],
  IDEMPOTENCY_CONFLICT: [409, 'Key already used with different input'],
  STALE: [412, 'Stale resource version'],
  TOO_LARGE: [413, 'Request too large'],
  INVALID: [422, 'Invalid input'],
  THROTTLED: [429, 'Too many requests'],
  UNAVAILABLE: [503, 'Service unavailable'],
  INTERNAL: [500, 'Internal error'],
}
export class ApiError extends Error {
  /** @param {keyof problems} code */
  constructor(code) {
    super(code)
    if (!Object.hasOwn(problems, code))
      throw new TypeError('Unknown API error code')
    this.code = code
  }
}

/** @type {import('express').ErrorRequestHandler} */
export function problemHandler(error, req, res, next) {
  if (res.headersSent) return next(error)
  const code =
    error instanceof ApiError
      ? error.code
      : error?.type === 'entity.parse.failed'
        ? 'MALFORMED'
        : error?.type === 'entity.too.large'
          ? 'TOO_LARGE'
          : 'INTERNAL'
  const [status, title] = problems[code]
  res
    .status(Number(status))
    .type('application/problem+json')
    .json({
      type: 'urn:reconplus:' + code.toLowerCase().replaceAll('_', '-'),
      title,
      status,
      code,
      requestId: res.getHeader('x-request-id'),
      retryable: status === 503 || status === 429,
    })
}
