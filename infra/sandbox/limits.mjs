// One loopback gateway owns one slot. Fixed buckets cannot grow with caller identities.
function bucket(capacity, perSecond, now) {
  let available = capacity
  let updated = now()
  return () => {
    const time = Math.max(updated, now())
    available = Math.min(
      capacity,
      available + ((time - updated) * perSecond) / 1000,
    )
    updated = time
    if (available < 1) return Math.ceil((1 - available) / perSecond)
    available--
    return 0
  }
}
export function limits(now) {
  return {
    visits: bucket(3, 1 / 60, now),
    entry: bucket(10, 0.2, now),
    anonymous: bucket(60, 3, now),
    session: bucket(30, 2, now),
    reads: bucket(90, 6, now),
    changes: bucket(30, 1, now),
  }
}
export function throttle(res, seconds) {
  return res.set('Retry-After', String(seconds)).sendStatus(429)
}
export function restrictServer(server) {
  server.maxConnections = 64
  server.maxHeadersCount = 64
  server.requestTimeout = 15000
  server.headersTimeout = 10000
  server.keepAliveTimeout = 5000
  server.maxRequestsPerSocket = 100
}
