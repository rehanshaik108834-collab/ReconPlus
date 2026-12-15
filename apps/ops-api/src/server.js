import { readFileSync } from 'node:fs'
import { configuration } from '@reconplus/contracts/index.js'
import { pool } from '@reconplus/messaging/database.js'
import { logger } from '@reconplus/observability/index.js'
import { lifecycle } from '@reconplus/observability/lifecycle.js'
import { client } from './upstream.js'
import { createApp } from './http.js'
import { startLive } from './live.js'

/** @param {string} name */
function secret(name) {
  const value = readFileSync('/run/secrets/' + name, 'utf8')
  if (!/^[a-f0-9]{64}$/.test(value))
    throw new Error('Invalid service credential')
  return value
}
const config = configuration(process.env)
const origin = new URL(process.env.OPS_ORIGIN ?? '')
if (
  origin.origin !== process.env.OPS_ORIGIN ||
  !(
    origin.protocol === 'https:' ||
    (config.NODE_ENV !== 'production' &&
      origin.protocol === 'http:' &&
      origin.hostname === '127.0.0.1')
  )
)
  throw new Error('Invalid browser origin')
const log = logger(config.SERVICE_NAME, config.LOG_LEVEL)
const db = pool(
  {
    host: 'postgres',
    database: 'ops_db',
    user: 'ops',
    password: secret('ops'),
  },
  () => log.error('database unavailable'),
)
const life = lifecycle([
  async () => {
    await db.query('SELECT 1 FROM app.users LIMIT 0')
  },
])
const server = createApp({
  db,
  log,
  life,
  origin,
  send: client(secret),
  demo:
    config.NODE_ENV !== 'production' && process.env.DEMO_CONTROLS === 'true',
}).listen(config.PORT)
const closeLive = startLive(server, db, origin, log)
async function stop() {
  await life.shutdown([closeLive, () => db.end()])
}
process.once('SIGTERM', stop)
process.once('SIGINT', stop)
