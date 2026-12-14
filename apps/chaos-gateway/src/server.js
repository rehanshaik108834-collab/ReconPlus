import { readFileSync } from 'node:fs'
import { configuration } from '@reconplus/contracts/index.js'
import { pool } from '@reconplus/messaging/database.js'
import { logger } from '@reconplus/observability/index.js'
import { lifecycle } from '@reconplus/observability/lifecycle.js'
import { createApp } from './http.js'
import { dispatch } from './worker.js'
import { adapters } from './providers.js'

/** @param {string} name */
function secret(name) {
  const s = readFileSync('/run/secrets/' + name, 'utf8')
  if (!/^[a-f0-9]{64}$/.test(s)) throw new Error('Invalid credential: ' + name)
  return s
}
const config = configuration(process.env)
if (
  config.NODE_ENV === 'production' ||
  process.env.SIMULATOR_ENABLED !== 'true'
)
  throw new Error('Demo profile required')
const log = logger(config.SERVICE_NAME, config.LOG_LEVEL)
const db = pool(
  {
    host: 'postgres',
    user: 'simulator',
    database: 'simulator_db',
    password: secret('simulator'),
  },
  () => log.error('database unavailable'),
)
const keys = new Map(
  Object.values(adapters).map(({ keyId }) => [
    keyId,
    Buffer.from(secret(keyId), 'hex'),
  ]),
)
const life = lifecycle([
  async () => {
    await db.query('SELECT 1 FROM app.deliveries LIMIT 0')
  },
])
const app = createApp({
  db,
  life,
  log,
  clientToken: secret('gateway_client'),
  adminToken: secret('gateway_admin'),
})
const server = app.listen(config.PORT)
const worker = Promise.all(
  Array.from({ length: 2 }, () => dispatch({ db, keys, log }, life.accepting)),
)
async function stop() {
  await life.shutdown([
    () =>
      new Promise((resolve, reject) =>
        server.close((error) => (error ? reject(error) : resolve())),
      ),
    async () => {
      await worker
    },
    () => db.end(),
  ])
}
process.once('SIGINT', stop)
process.once('SIGTERM', stop)
