/** @param {string|null} header @param {number} [now] */
export function retryDelay(header, now = Date.now()) {
  if (!header) return 0
  const ms = /^\d+$/.test(header)
    ? Number(header) * 1000
    : Date.parse(header) - now
  return Number.isFinite(ms) && ms > 0 ? Math.min(ms, 86400000) : 0
}

export class ProviderUnavailable extends Error {
  /** @param {Response} response */
  constructor(response) {
    super('Provider unavailable')
    this.delay = retryDelay(response.headers.get('retry-after'))
    this.code = response.status === 429 ? 'THROTTLED' : 'UNAVAILABLE'
  }
}

/** @param {import('pg').PoolClient} client @param {string} gateway @param {number} delay */
export async function pauseProvider(client, gateway, delay) {
  await client.query(
    `INSERT INTO app.provider_pauses(gateway,until_at) VALUES ($1,clock_timestamp()+$2 * interval '1 millisecond')
     ON CONFLICT(gateway) DO UPDATE SET until_at=greatest(provider_pauses.until_at,excluded.until_at)`,
    [gateway, delay],
  )
}
