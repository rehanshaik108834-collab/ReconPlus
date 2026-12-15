import { readFileSync } from 'node:fs'
import { configuration } from '@reconplus/contracts/index.js'
import { pool } from '@reconplus/messaging/database.js'
import { logger } from '@reconplus/observability/index.js'
import { lifecycle } from '@reconplus/observability/lifecycle.js'
import { worker } from './runs.js'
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
    database: 'recon_db',
    user: 'recon',
    password: secret('recon'),
  },
  () => log.error('database unavailable'),
)
const life = lifecycle([
  async () => {
    await db.query('SELECT 1 FROM app.runs LIMIT 0')
  },
])
const server = createApp({
  db,
  life,
  log,
  tokens: {
    finance: secret('recon_finance'),
    operator: secret('recon_operator'),
    reader: secret('recon_reader'),
  },
  recovery: secret('recon_recovery'),
}).listen(config.PORT)
const processing = worker(db, secret('movement_controls'), log, life.accepting)
async function stop() {
  await life.shutdown([
    () =>
      new Promise((resolve, reject) =>
        server.close((e) => (e ? reject(e) : resolve())),
      ),
    () => processing,
    () => db.end(),
  ])
}
process.once('SIGTERM', stop)
process.once('SIGINT', stop)
