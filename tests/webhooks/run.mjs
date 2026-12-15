import { execFileSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'
const project = 'reconplus-webhooks-' + randomUUID()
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
      'tests/webhooks/compose.yaml',
      '--profile',
      'demo',
      ...args,
    ],
    { stdio: 'inherit', timeout: 300000 },
  )
}
const run = (stage) =>
  compose(
    'exec',
    '-T',
    'gateway-proxy',
    'node',
    'tests/webhooks/check.mjs',
    stage,
  )
try {
  compose('build', 'migrate')
  compose('build', 'webhook-intake', 'payments', 'chaos-gateway')
  compose(
    'up',
    '--wait',
    '--wait-timeout',
    '125',
    'payments',
    'chaos-gateway',
    'gateway-proxy',
    'webhook-intake',
    'intake-events',
    'payment-events',
  )
  run('normal')
  compose('stop', 'redpanda')
  run('offline')
  compose('up', '--wait', '--no-deps', 'webhook-intake')
  run('replay')
  compose('up', '--wait', '--no-deps', 'redpanda')
  run('restored')
  compose('stop', 'postgres')
  run('db-down')
} catch (error) {
  compose(
    'logs',
    '--tail',
    '12',
    'intake-events',
    'payment-events',
    'payments',
    'webhook-intake',
    'chaos-gateway',
  )
  throw error
} finally {
  compose('down', '--volumes')
}
