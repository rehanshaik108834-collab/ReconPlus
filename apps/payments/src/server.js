import { readFileSync } from 'node:fs'
import { configuration } from '@reconplus/contracts/index.js'
import { pool } from '@reconplus/messaging/database.js'
import { logger } from '@reconplus/observability/index.js'
import { lifecycle } from '@reconplus/observability/lifecycle.js'
import { createApp } from './http.js'
import { dispatch } from './dispatch.js'
import { dispatchRefunds } from './refund-worker.js'
import { sweep } from './sweeper.js'

/** @param {string} name */
function secret(name) {
  const value = readFileSync('/run/secrets/' + name, 'utf8')
  if (!/^[a-f0-9]{64}$/.test(value))
    throw new Error('Invalid service credential')
  return value
}
const config = configuration(process.env)
const log = logger(config.SERVICE_NAME, config.LOG_LEVEL)
const db = pool(
  {
    host: 'postgres',
    user: 'payments',
    database: 'payments_db',
    // Checkout shares this pool with two dispatchers, refunds and recovery.
    max: 6,
    min: 5,
    password: secret('payments'),
  },
  () => log.error('database unavailable'),
)
const life = lifecycle([
  async () => {
    await db.query('SELECT 1 FROM app.dispatch_jobs LIMIT 0')
  },
])
const test = config.NODE_ENV === 'test'
const provider = {
  db,
  log,
  token: secret('gateway_client'),
  base: test ? 'http://gateway-proxy:4005' : 'http://chaos-gateway:4005',
  timeoutMs: test ? 2000 : 5000,
  leaseMs: test ? 7000 : 30000,
}
const controller = new AbortController()
const worker = Promise.all([
  dispatch(provider, life.accepting),
  dispatch(provider, life.accepting),
])
const refunds = dispatchRefunds(provider, life.accepting)
const polling = sweep(provider, controller.signal)
const server = createApp({
  db,
  life,
  log,
  recoveryToken: secret('recovery_token'),
  burstToken:
    config.NODE_ENV !== 'production' && process.env.DEMO_CONTROLS === 'true'
      ? secret('demo_bursts')
      : undefined,
  insightToken: secret('payments_insights'),
  controlToken: secret('capture_controls'),
  movementToken: secret('movement_controls'),
}).listen(config.PORT)
// Allow the upstream pool to retire idle connections before the server does.
server.keepAliveTimeout = 30000
async function stop() {
  controller.abort()
  await life.shutdown([
    () =>
      new Promise((resolve, reject) =>
        server.close((e) => (e ? reject(e) : resolve())),
      ),
    async () => {
      await worker
    },
    () => polling,
    () => refunds,
    () => db.end(),
  ])
}
process.once('SIGINT', stop)
process.once('SIGTERM', stop)
