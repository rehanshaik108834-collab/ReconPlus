import { readFileSync } from 'node:fs'
import { configuration } from '@reconplus/contracts/index.js'
import { pool } from '@reconplus/messaging/database.js'
import { logger } from '@reconplus/observability/index.js'
import { lifecycle } from '@reconplus/observability/lifecycle.js'
import { createApp } from './http.js'
import { archive } from './receipts.js'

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
    user: 'intake',
    database: 'intake_db',
    password: secret('intake'),
  },
  () => log.error('database unavailable'),
)
const life = lifecycle([
  async () => {
    await db.query('SELECT 1 FROM app.receipts LIMIT 0')
  },
])
const keys = new Map(
  [
    ['MOCK_RAZORPAY', 'gateway_upi'],
    ['MOCK_STRIPE', 'gateway_card'],
  ].map(([provider, name]) => [
    provider,
    new Map([[name, Buffer.from(secret(name), 'hex')]]),
  ]),
)
const server = createApp({
  log,
  life,
  keys,
  insights: { db, token: secret('intake_insights') },
  save: (input) => archive(db, input),
}).listen(config.PORT)
async function stop() {
  await life.shutdown([
    () =>
      new Promise((resolve, reject) =>
        server.close((e) => (e ? reject(e) : resolve())),
      ),
    () => db.end(),
  ])
}
process.once('SIGINT', stop)
process.once('SIGTERM', stop)
