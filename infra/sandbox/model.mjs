import assert from 'node:assert/strict'
import { basename, join, resolve } from 'node:path'
export function model(config, project, secrets, port) {
  const origin = 'http://127.0.0.1:' + port
  const spec = JSON.parse(config)
  assert.equal(spec.name, project)
  delete spec.services.console
  const platform = spec.services.migrate.platform
  assert.ok(
    platform === 'linux/amd64' || platform === 'linux/arm64',
    'Unsupported sandbox platform',
  )
  for (const ref of Object.values(spec.secrets)) {
    assert.equal(ref.file, resolve('.secrets', basename(ref.file)))
    ref.file = join(secrets, basename(ref.file))
  }
  const bind = spec.services.migrate.volumes.find(
    (v) => v.target === '/run/secrets',
  )
  assert.equal(bind.source, resolve('.secrets'))
  bind.source = secrets
  const mounts = new Map([
    ['/run/secrets', secrets],
    ['/migrations', resolve('infra/postgres')],
    ['/simulator-migrations', resolve('apps/chaos-gateway/migrations')],
    ['/payments-migrations', resolve('apps/payments/migrations')],
    ['/intake-migrations', resolve('apps/webhook-intake/migrations')],
    ['/ledger-migrations', resolve('apps/ledger/migrations')],
    ['/recon-migrations', resolve('apps/reconciliation/migrations')],
    ['/ops-migrations', resolve('apps/ops-api/migrations')],
  ])
  for (const [key, resource] of Object.entries({
    ...spec.volumes,
    ...spec.networks,
  })) {
    assert.equal(resource.name, project + '_' + key)
    assert.ok(!resource.external && !resource.driver_opts)
  }
  for (const [name, service] of Object.entries(spec.services)) {
    assert.equal(service.platform, platform, 'Mixed sandbox platforms: ' + name)
    for (const option of [
      'devices',
      'device_cgroup_rules',
      'cap_add',
      'pid',
      'ipc',
      'uts',
      'volumes_from',
      'use_api_socket',
      'security_opt',
      'gpus',
    ])
      assert.ok(
        !Object.hasOwn(service, option),
        'Unexpected sandbox privilege: ' + option,
      )
    delete service.build
    if (['chaos-gateway', 'payments', 'recon-events'].includes(name))
      service.environment = { ...service.environment, SANDBOX_STORE: '1' }
    service.cpus = 1
    service.mem_limit =
      name === 'redpanda' ? '1536m' : name === 'postgres' ? '768m' : '384m'
    service.pids_limit = 128
    service.logging = {
      driver: 'json-file',
      options: { 'max-size': '5m', 'max-file': '2' },
    }
    assert.ok(
      !service.container_name && !service.network_mode && !service.privileged,
    )
    assert.deepEqual(Object.keys(service.networks), ['default'])
    for (const v of service.volumes ?? []) {
      if (v.type === 'bind') {
        assert.ok(
          name === 'migrate' && v.read_only === true && mounts.has(v.target),
        )
        assert.equal(v.source, mounts.get(v.target))
        mounts.delete(v.target)
      } else
        assert.ok(v.type === 'volume' && Object.hasOwn(spec.volumes, v.source))
    }
    if (name === 'ops-api') {
      assert.equal(service.ports.length, 1)
      assert.equal(service.ports[0].host_ip, '127.0.0.1')
      assert.equal(service.ports[0].published, port)
      assert.equal(service.environment.OPS_ORIGIN, origin)
    } else assert.ok(!service.ports?.length)
  }
  assert.deepEqual(Object.keys(spec.networks), ['default'])
  spec.networks.default.internal = true
  spec.networks.entry = { name: project + '_entry' }
  spec.services['ops-api'].networks.entry = null
  return JSON.stringify(spec)
}
