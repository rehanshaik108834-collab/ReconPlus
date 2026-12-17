import { createServer } from 'node:http'
import { once } from 'node:events'
import { expect, test, vi } from 'vitest'
import { createDriver } from './driver.mjs'
import { peakOverlap } from './stats.mjs'

test('a fresh burst performs DNS and opens 100 overlapping connections after paced traffic', async () => {
  let connections = 0
  const pending = []
  const server = createServer((req, res) => {
    req.resume()
    const reply = () => {
      res.writeHead(202)
      res.end(JSON.stringify({ paymentId: req.headers['idempotency-key'] }))
    }
    if (req.headers['idempotency-key'].startsWith('prior-')) return reply()
    pending.push(reply)
    if (pending.length === 100) for (const send of pending) send()
  })
  server.on('connection', () => connections++)
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const resolveHost = vi.fn(async () => [{ address: '127.0.0.1' }])
  const options = { port: server.address().port, resolveHost }
  const input = { merchant: 'test', prefix: 'prior-', seed: 14042 }
  const prior = createDriver(options)
  const burst = createDriver(options)
  try {
    await prior.pay(input, 0)
    prior.disconnect()
    expect(connections).toBe(1)
    expect(resolveHost).toHaveBeenCalledTimes(1)
    const results = await Promise.all(
      Array.from({ length: 100 }, (_, i) =>
        burst.pay({ ...input, prefix: 'burst-' }, i),
      ),
    )
    expect(resolveHost).toHaveBeenCalledTimes(2)
    expect(connections).toBe(101)
    expect(peakOverlap(results)).toBe(100)
    expect(new Set(results.map((r) => r.id)).size).toBe(100)
  } finally {
    prior.disconnect()
    burst.disconnect()
    server.closeAllConnections()
    server.close()
  }
})
