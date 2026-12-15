import { execFileSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'
const project = 'reconplus-ops-' + randomUUID()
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
      'tests/ops/compose.yaml',
      '--profile',
      'demo',
      ...args,
    ],
    { stdio: 'inherit', timeout: 480000 },
  )
}
const services = [
  'recon',
  'recon-events',
  'payments',
  'chaos-gateway',
  'webhook-intake',
  'intake-events',
  'payment-events',
  'ledger',
  'ledger-events',
  'ops-events',
  'ops-api',
]
function check(stage) {
  compose(
    'run',
    '--rm',
    '--no-deps',
    'ops-test',
    'node',
    'tests/ops/check.mjs',
    stage,
  )
}
try {
  compose('build', 'migrate')
  compose('build', 'webhook-intake', 'payments', 'chaos-gateway')
  compose('up', '--wait', 'postgres')
  compose('run', '--rm', '--no-deps', 'migrate')
  compose('run', '--rm', '--no-deps', 'migrate')
  compose('up', '--wait', '--wait-timeout', '180', ...services)
  check('operations')
  compose('stop', 'ledger')
  check('outage')
} catch (error) {
  compose('logs', '--tail', '12', ...services)
  throw error
} finally {
  compose('down', '--volumes')
}
