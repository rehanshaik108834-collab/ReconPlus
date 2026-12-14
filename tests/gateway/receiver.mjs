import { createServer } from 'node:http'
const events = []
createServer(async (req, res) => {
  if (req.method === 'GET') {
    res.setHeader('content-type', 'application/json')
    res.end(JSON.stringify(events))
    return
  }
  const parts = []
  for await (const part of req) parts.push(part)
  const body = Buffer.concat(parts).toString()
  const raw = JSON.parse(body)
  const status =
    raw.kind === 'FAILED' &&
    (raw.gateway === 'MOCK_RAZORPAY' || !events.some((e) => e.body === body))
      ? 503
      : 200
  events.push({ body, headers: req.headers, path: req.url, status })
  res.writeHead(status).end()
}).listen(4002)
