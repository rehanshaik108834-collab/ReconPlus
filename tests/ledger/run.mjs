import { execFileSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'
const project = 'reconplus-books-' + randomUUID()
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
      'tests/ledger/compose.yaml',
      '--profile',
      'demo',
      ...args,
    ],
    { stdio: 'inherit', timeout: 240000 },
  )
}
const run = (stage) =>
  compose(
    'run',
    '--rm',
    '--no-deps',
    'ledger-test',
    'node',
    'tests/ledger/check.mjs',
    stage,
  )
try {
  compose('build', 'migrate')
  compose('build', 'webhook-intake', 'payments', 'chaos-gateway')
  compose('up', '--wait', 'postgres')
  compose('run', '--rm', '--no-deps', 'migrate')
  run('database')
  if (process.argv[2] !== 'database') {
    compose(
      'up',
      '--wait',
      '--wait-timeout',
      '150',
      'payments',
      'chaos-gateway',
      'webhook-intake',
      'intake-events',
      'payment-events',
      'ledger',
    )
    run('omission')
    compose('up', '--wait', 'ledger-events')
    run('posted')
    compose('restart', '--no-deps', 'ledger-events')
    compose('up', '--wait', '--no-deps', 'ledger-events')
    run('replay')
    compose('stop', 'payments')
    run('offline')
  }
  run('progress')
} catch (error) {
  compose(
    'logs',
    '--tail',
    '15',
    'ledger-events',
    'ledger',
    'payments',
    'payment-events',
  )
  throw error
} finally {
  compose('down', '--volumes')
}
