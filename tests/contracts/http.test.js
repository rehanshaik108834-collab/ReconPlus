import express from 'express'
import { problem, ready, live, openapi } from '@reconplus/contracts/http.js'
import request from 'supertest'
import { test, expect } from 'vitest'
import {
  logger,
  currentContext,
  requestContext,
  problemHandler,
  ApiError,
} from '@reconplus/observability/index.js'
import { lifecycle } from '@reconplus/observability/lifecycle.js'

test('nonstandard UUIDs cannot invalidate outgoing events', async () => {
  const app = express().use(requestContext(logger('test', 'silent')))
  app.get('/', (_req, res) => res.json(currentContext()))
  const result = await request(app)
    .get('/')
    .set('x-correlation-id', 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa')
  expect(result.body.correlationId).toBe(result.body.requestId)
})

test('concurrent request IDs and allowlisted logs', async () => {
  let lines = ''
  const log = logger('test', 'info', {
    write: (s) => {
      lines += s
    },
  })
  const app = express().use(requestContext(log))
  log.error(new Error('secret'))
  app.get('/', async (req, res) => {
    await Promise.resolve()
    log.info(
      {
        headers: req.headers,
        body: 'secret',
        password: 'secret',
        err: new Error('secret'),
      },
      'received',
    )
    res.json(currentContext())
  })
  const ids = [crypto.randomUUID(), crypto.randomUUID()]
  const results = await Promise.all(
    ids.map((id) =>
      request(app)
        .get('/')
        .set('authorization', 'secret')
        .set('x-correlation-id', id),
    ),
  )
  results.forEach(({ headers, body }, i) => {
    expect(headers['x-request-id']).toBe(body.requestId)
    expect(body.correlationId).toBe(ids[i])
    expect(lines).toContain(ids[i])
  })
  expect(lines).not.toContain('secret')
  expect(currentContext()).toBeUndefined()
})
test('problem responses suppress raw parser and runtime errors', async () => {
  const app = express()
    .use(requestContext(logger('test', 'silent')))
    .use(express.json({ limit: 40 }))
  app.post('/', async (req) => {
    if (req.body.invalid) throw new ApiError('INVALID')
    throw new Error('secret')
  })
  app.use(problemHandler)
  for (const [status, body] of [
    [400, '{secret'],
    [413, 'x'.repeat(50)],
    [422, '{"invalid":true}'],
    [500, '{}'],
  ]) {
    const result = await request(app).post('/').type('json').send(String(body))
    expect(result.status).toBe(status)
    expect(result.type).toBe('application/problem+json')
    problem.parse(result.body)
    expect(result.body.requestId).toBe(result.headers['x-request-id'])
    expect(result.text).not.toContain('secret')
  }
})
test('readiness times out and shutdown drains once in order', async () => {
  const app = express()
  let healthy = true
  const life = lifecycle(
    [() => (healthy ? Promise.resolve() : new Promise(() => {}))],
    30,
  )
  life.mount(app)
  expect(
    ready.parse((await request(app).get('/health/ready').expect(200)).body)
      .ready,
  ).toBe(true)
  expect(openapi.paths['/health/ready'].get.responses).toHaveProperty('503')
  healthy = false
  await request(app).get('/health/ready').expect(503)
  healthy = true
  const calls = [0]
  const shutdown = life.shutdown([
    async () => {
      calls.push(1)
    },
    async () => {
      calls.push(2)
    },
  ])
  expect(life.accepting()).toBe(false)
  expect(life.shutdown([])).toBe(shutdown)
  await shutdown
  expect(calls).toEqual([0, 1, 2])
  await request(app).get('/health/ready').expect(503)
  live.parse((await request(app).get('/health/live').expect(200)).body)
})
