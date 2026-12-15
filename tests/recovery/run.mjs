import { execFileSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'
const project = 'reconplus-recovery-' + randomUUID()
const ledger = process.argv.includes('--ledger')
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
      'tests/recovery/compose.yaml',
      '--profile',
      'demo',
      ...args,
    ],
    { stdio: 'inherit', timeout: 300000 },
  )
}
const run = (stage) =>
  compose(
    'run',
    '--rm',
    '--no-deps',
    'recovery-test',
    'node',
    'tests/recovery/check.mjs',
    stage,
    ...(ledger ? ['--ledger'] : []),
  )
try {
  compose('build', 'migrate')
  compose('build', 'webhook-intake', 'payments', 'chaos-gateway')
  compose(
    'up',
    '--wait',
    '--wait-timeout',
    '150',
    'payments',
    'chaos-gateway',
    'webhook-intake',
    'gateway-proxy',
    'payment-events',
    'intake-events',
    ...(ledger ? ['ledger', 'ledger-events'] : []),
  )
  run('start')
  compose('kill', '-s', 'SIGKILL', 'payment-events')
  compose('up', '--wait', '--no-deps', 'payment-events')
  run('verify')
} catch (error) {
  compose(
    'logs',
    '--tail',
    '15',
    'payment-events',
    'payments',
    'gateway-proxy',
    ...(ledger ? ['ledger-events', 'ledger'] : []),
  )
  throw error
} finally {
  compose('down', '--volumes')
}
