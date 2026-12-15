import { readFileSync } from 'node:fs'
import { configuration } from '@reconplus/contracts/index.js'
import { pool } from '@reconplus/messaging/database.js'
import { logger } from '@reconplus/observability/index.js'
import { lifecycle } from '@reconplus/observability/lifecycle.js'
import { createApp } from './http.js'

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
    database: 'ledger_db',
    user: 'ledger',
    password: secret('ledger'),
  },
  () => log.error('database unavailable'),
)
const life = lifecycle([
  async () => {
    await db.query('SELECT 1 FROM app.journals LIMIT 0')
  },
])
const server = createApp({
  db,
  life,
  log,
  readToken: secret('ledger_reader'),
  recoveryToken: secret('ledger_recovery'),
  controlToken: secret('capture_controls'),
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
process.once('SIGTERM', stop)
process.once('SIGINT', stop)
