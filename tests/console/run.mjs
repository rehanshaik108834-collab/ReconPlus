import { execFileSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { createServer } from 'node:net'
const port = await new Promise((resolve, reject) => {
  const s = createServer().once('error', reject)
  s.listen(0, '127.0.0.1', () => {
    const port = s.address().port
    s.close(() => resolve(String(port)))
  })
})
const project = 'reconplus-console-' + randomUUID()
const env = { ...process.env, OPS_PORT: port, CONSOLE_TEST_PROJECT: project }
function compose(...args) {
  execFileSync(
    'docker',
    ['compose', '-p', project, '--profile', 'demo', ...args],
    { env, stdio: 'inherit', timeout: 480000 },
  )
}
try {
  compose('build', 'migrate')
  compose('build', 'webhook-intake', 'payments', 'chaos-gateway')
  compose(
    'up',
    '--wait',
    '--wait-timeout',
    '180',
    'ops-api',
    'ops-events',
    'payments',
    'payment-events',
    'chaos-gateway',
    'webhook-intake',
    'intake-events',
    'ledger',
    'ledger-events',
    'recon',
    'recon-events',
  )
  execFileSync(process.execPath, ['tests/console/check.mjs'], {
    env,
    stdio: 'inherit',
    timeout: 360000,
  })
} finally {
  compose('down', '--volumes')
}
