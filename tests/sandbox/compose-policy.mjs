import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { model } from '../../infra/sandbox/model.mjs'
import { resolve } from 'node:path'

for (const platform of ['linux/amd64', 'linux/arm64']) {
  const args = [
    'compose',
    '-f',
    'compose.yaml',
    '-p',
    'rp-check',
    '--profile',
    'demo',
    'config',
    '--format',
    'json',
  ]
  const env = {
    ...process.env,
    OPS_PORT: '41234',
    RECONPLUS_PLATFORM: platform,
  }
  const config = execFileSync('docker', args, { encoding: 'utf8', env })
  const data = model(config, 'rp-check', resolve('private-check'), '41234')
  args[2] = '-'
  const spec = JSON.parse(
    execFileSync('docker', args, { encoding: 'utf8', env, input: data }),
  )
  const services = Object.values(spec.services)
  assert.equal(services.length, 14)
  assert.equal(services.flatMap((s) => s.ports ?? []).length, 1)
  const [port] = spec.services['ops-api'].ports
  assert.equal(port.host_ip, '127.0.0.1')
  assert.equal(port.published, '41234')
  assert.equal(port.target, 4000)
  assert.equal(spec.networks.default.internal, true)
  for (const service of services) {
    assert.equal(service.platform, platform)
    assert.equal(Number(service.cpus), 1)
    assert.equal(service.pids_limit, 128)
    assert.ok(
      Number(service.mem_limit) > 0 &&
        Number(service.mem_limit) <= 1536 * 1024 * 1024,
    )
  }
  console.log(
    platform,
    'verified',
    services.length,
    'services, loopback only, resource limits intact',
  )
}
