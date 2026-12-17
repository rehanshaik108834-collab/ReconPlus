import { Agent, request } from 'node:http'
import { lookup } from 'node:dns/promises'

// Discover all healthy Compose replicas at the start of the isolated stage.
// Include DNS in latency and allow 100 simultaneous independent sockets.
export function createDriver({ resolveHost = lookup, port = 4000 } = {}) {
  const agent = new Agent({ keepAlive: true, maxSockets: 100 })
  let destination
  async function submit(merchant, index, orderRef, body) {
    destination ??= resolveHost('ops-api', { all: true, family: 4 })
    const endpoints = await destination
    const { address } = endpoints[index % endpoints.length]
    const response = await new Promise((resolve, reject) => {
      const req = request(
        {
          agent,
          hostname: address,
          port,
          path: '/api/v1/payments',
          method: 'POST',
          headers: {
            host: 'ops-api:4000',
            authorization: merchant,
            'idempotency-key': orderRef,
            'content-type': 'application/json',
          },
          signal: AbortSignal.timeout(30000),
        },
        resolve,
      )
      req.once('error', reject)
      req.end(JSON.stringify(body))
    })
    const chunks = []
    for await (const chunk of response) chunks.push(chunk)
    const data = JSON.parse(Buffer.concat(chunks).toString())
    if (response.statusCode !== 202 || !data.paymentId)
      throw Error('HTTP ' + response.statusCode)
    return data
  }
  async function pay({ merchant, prefix, seed }, index) {
    const orderRef = prefix + index
    const start = performance.now()
    try {
      const data = await submit(merchant, index, orderRef, {
        gateway: index % 4 ? 'MOCK_RAZORPAY' : 'MOCK_STRIPE',
        orderRef,
        currency: 'INR',
        amountPaise: String(10000 + ((index * 7919 + seed) % 100000)),
      })
      return { start, end: performance.now(), id: data.paymentId }
    } catch (error) {
      return { start, end: performance.now(), error: error.message }
    }
  }
  return { pay, disconnect: () => agent.destroy() }
}
