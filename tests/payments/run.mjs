import { execFileSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'
const project = 'reconplus-checkout-' + randomUUID()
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
      'tests/payments/compose.yaml',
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
    'tests/payments/check.mjs',
    stage,
  )
try {
  compose('build', 'migrate', 'payments', 'chaos-gateway')
  compose(
    'up',
    '--wait',
    'payments',
    'chaos-gateway',
    'gateway-proxy',
    'test-receiver',
  )
  run('before')
  compose('kill', '-s', 'SIGKILL', 'payments')
  compose('up', '--wait', '--no-deps', 'payments')
  run('after')
} catch (error) {
  compose('logs', '--tail', '8', 'payments', 'gateway-proxy', 'chaos-gateway')
  throw error
} finally {
  compose('down', '--volumes')
}
