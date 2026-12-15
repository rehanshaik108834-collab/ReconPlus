import { execFileSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'
const project = 'reconplus-refunds-' + randomUUID()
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
      'tests/refunds/compose.yaml',
      '--profile',
      'demo',
      ...args,
    ],
    { stdio: 'inherit', timeout: 240000 },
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
    'gateway-proxy',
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
    'refund-test',
    'node',
    'tests/refunds/check.mjs',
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
    'gateway-proxy',
    'chaos-gateway',
    'webhook-intake',
  )
  throw error
} finally {
  compose('down', '--volumes')
}
