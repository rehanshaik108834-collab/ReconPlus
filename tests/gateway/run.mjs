import { execFileSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'

const project = 'reconplus-test-' + randomUUID()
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
      'tests/gateway/compose.yaml',
      '--profile',
      'demo',
      ...args,
    ],
    { stdio: 'inherit', timeout: 240000 },
  )
}
try {
  compose('build', 'chaos-gateway', 'migrate')
  compose('up', '--wait', 'chaos-gateway', 'test-receiver')
  compose(
    'exec',
    '-T',
    'test-receiver',
    'node',
    'tests/gateway/check.mjs',
    'before',
  )
  compose('restart', '--no-deps', 'chaos-gateway')
  compose('up', '--wait', '--no-deps', 'chaos-gateway')
  compose(
    'exec',
    '-T',
    'test-receiver',
    'node',
    'tests/gateway/check.mjs',
    'after',
  )
} catch (error) {
  compose('logs', '--tail', '15', 'chaos-gateway', 'migrate', 'test-receiver')
  throw error
} finally {
  // Only this invocation's UUID-scoped, disposable Compose project.
  compose('down', '--volumes')
}
