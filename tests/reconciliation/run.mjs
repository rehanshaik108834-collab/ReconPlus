import { execFileSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'
const project = 'reconplus-reconciliation-' + randomUUID()
function compose(...args) {
  execFileSync(
    'docker',
    [
      'compose',
      '-p',
      project,
      '-f',
      'compose.yaml',
      '-f',
      'tests/reconciliation/compose.yaml',
      '--profile',
      'demo',
      ...args,
    ],
    { stdio: 'inherit', timeout: 480000 },
  )
}
try {
  compose('build', 'migrate')
  compose('build', 'webhook-intake', 'payments', 'chaos-gateway')
  compose('up', '--wait', 'postgres')
  compose('run', '--rm', '--no-deps', 'migrate')
  compose(
    'up',
    '--wait',
    '--wait-timeout',
    '180',
    'recon',
    'recon-events',
    'payments',
    'chaos-gateway',
    'webhook-intake',
    'intake-events',
    'payment-events',
    'ledger',
    'ledger-events',
  )
  compose(
    'run',
    '--rm',
    '--no-deps',
    'recon-test',
    'node',
    'tests/reconciliation/check.mjs',
  )
  compose(
    'run',
    '--rm',
    '--no-deps',
    'recon-test',
    'node',
    'tests/reconciliation/check.mjs',
    'batch',
  )
} catch (error) {
  compose(
    'logs',
    '--tail',
    '15',
    'ledger-events',
    'ledger',
    'payments',
    'payment-events',
    'recon',
    'recon-events',
    'chaos-gateway',
    'webhook-intake',
  )
  throw error
} finally {
  compose('down', '--volumes')
}
