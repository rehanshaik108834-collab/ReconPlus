import { randomBytes } from 'node:crypto'
import { mkdirSync, readFileSync, writeFileSync, readdirSync } from 'node:fs'
import { owners } from './tools/owners.mjs'

mkdirSync('.secrets', { recursive: true, mode: 0o700 })
const existing = readdirSync('.secrets')
function ensureGroup(names) {
  const initialize = !names.some((name) => existing.includes(name))
  for (const name of names) {
    const path = '.secrets/' + name
    if (initialize) {
      writeFileSync(path, randomBytes(32).toString('hex'), {
        flag: 'wx',
        mode: 0o600,
      })
    } else if (!/^[a-f0-9]{64}$/.test(readFileSync(path, 'utf8'))) {
      throw new Error('Invalid local credential file: ' + path)
    }
  }
}
ensureGroup([
  'postgres',
  ...owners.flatMap((name) => [name, name + '_migrator']),
])
ensureGroup(['gateway_client', 'gateway_admin', 'gateway_upi', 'gateway_card'])
ensureGroup(['merchant_token'])
ensureGroup(['demo_bursts'])
ensureGroup([
  'ops_viewer',
  'ops_operator',
  'ops_finance',
  'ops_admin',
  'payments_insights',
  'intake_insights',
])
ensureGroup(['recovery_token'])
ensureGroup(['ledger_reader', 'ledger_recovery', 'capture_controls'])
ensureGroup([
  'recon_reader',
  'recon_finance',
  'recon_operator',
  'recon_recovery',
  'movement_controls',
])
