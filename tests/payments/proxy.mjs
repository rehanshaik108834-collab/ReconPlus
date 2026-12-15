import express from 'express'
import { readFileSync } from 'node:fs'
import { randomUUID } from 'node:crypto'
const target = 'http://chaos-gateway:4005'
const app = express().use(express.json())
const stats = { posts: {}, lookups: {}, committed: false, release: false }
function scenarioRules(order) {
  if (order === 'decline') return { failureBps: 10000 }
  if (order === 'duplicates') return { duplicateCount: 4, outOfOrder: true }
  if (order.startsWith('four-batch-')) return { duplicateCount: 3 }
  if (order === 'review' || order.startsWith('drop-')) return { dropBps: 10000 }
  return null
}
const held = new Map(
  ['review', 'late-conflict'].map((name) => [name, Promise.withResolvers()]),
)
app.post('/test/respond/:name', (req, res) => {
  held.get(req.params.name)?.resolve()
  res.end()
})
app.get('/test/state', (req, res) => res.json(stats))
app.post('/test/release', (req, res) => {
  stats.release = true
  res.end()
})
app.all('/internal/v1/{*path}', async (req, res) => {
  const headers = { authorization: req.get('authorization') }
  const isCharge = req.method === 'POST'
  const ref = isCharge ? req.body.requestRef : req.params.path.at(-1)
  const counter = isCharge ? stats.posts : stats.lookups
  counter[ref] = (counter[ref] ?? 0) + 1
  if (isCharge) {
    if (
      (req.body.orderRef === 'before-commit' ||
        (req.body.chargeProviderId &&
          req.body.orderRef === 'refund-before-commit')) &&
      counter[ref] === 1
    )
      return res.sendStatus(503)
    headers['content-type'] = 'application/json'
    headers['idempotency-key'] = req.get('idempotency-key')
    const refund = req.body.chargeProviderId
    const rules = refund
      ? scenarioRules(req.body.orderRef.slice('refund-'.length))
      : scenarioRules(req.body.orderRef)
    if (rules && req.body.gateway === 'MOCK_RAZORPAY') {
      const scenario = await fetch(target + '/api/v1/chaos/scenarios', {
        method: 'POST',
        headers: {
          authorization:
            'Bearer ' + readFileSync('/run/secrets/gateway_admin', 'utf8'),
          'content-type': 'application/json',
          'idempotency-key': randomUUID(),
        },
        body: JSON.stringify({ seed: 1, ...rules }),
      })
      req.body.scenarioId = (await scenario.json()).scenarioId
    }
  }
  const result = await fetch(target + req.originalUrl, {
    method: req.method,
    headers,
    body: isCharge ? JSON.stringify(req.body) : undefined,
  })
  const body = await result.json()
  if (
    body.chargeProviderId &&
    isCharge &&
    body.orderRef === 'refund-drop-timeout'
  )
    return
  if (body.chargeProviderId && body.orderRef === 'refund-drop-conflict')
    body.chargeProviderId = 'pay_incorrect'
  if (!isCharge && body.orderRef === 'drop-throttle' && counter[ref] === 1)
    return res.set('Retry-After', '3').sendStatus(429)
  if (!isCharge && body.orderRef === 'drop-outage' && counter[ref] === 1)
    return res.sendStatus(503)
  if (!isCharge && body.orderRef === 'drop-disagree') body.amountPaise = '9'
  if (held.has(body.orderRef)) await held.get(body.orderRef).promise
  if (body.orderRef === 'late-conflict') body.status = 'FAILED'
  if (body.orderRef === 'crash' && !stats.release) {
    stats.committed = true
    return
  }
  if (body.orderRef === 'timeout' && isCharge) return
  if (body.orderRef === 'mismatch') body.amountPaise = '1'
  res.status(result.status).json(body)
})
app.listen(4005)
