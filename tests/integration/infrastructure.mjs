import { execFileSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import assert from 'node:assert/strict'

function compose(...args) {
  return execFileSync('docker', ['compose', ...args], {
    encoding: 'utf8',
    timeout: 180000,
  })
}
const topic = 'reconplus-probe-' + randomUUID()
const topicCommand = (...args) =>
  compose('exec', '-T', 'redpanda', 'rpk', 'topic', ...args)
function verify(mode) {
  console.log(
    compose(
      'run',
      '--rm',
      '--no-deps',
      'migrate',
      'node',
      'verify.mjs',
      mode,
      topic,
    ),
  )
}
topicCommand('create', topic, '-p', '1', '-r', '1')
try {
  verify('write')
  compose('restart', '--no-deps', 'postgres', 'redpanda')
  compose('up', '--wait', '--wait-timeout', '120')
  verify('read')
  const address = compose('port', 'console', '8080').trim()
  assert.match(address, /^127\.0\.0\.1:\d+$/)
  for (const route of ['/', '/api/topics']) {
    const response = await fetch('http://' + address + route, {
      signal: AbortSignal.timeout(10000),
    })
    assert.equal(response.status, 200)
    const body = await response.text()
    if (route === '/api/topics')
      assert.ok(body.includes(topic), 'Console did not list probe topic')
    else assert.match(body, /<html/i)
  }
  console.log('Console UI and broker topic listing verified')
} finally {
  topicCommand('delete', topic)
}
