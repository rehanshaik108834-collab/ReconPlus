import { resolve } from 'node:path'
import { it, expect } from 'vitest'
import { model } from '../../infra/sandbox/model.mjs'
function config() {
  return {
    name: 'rp-test',
    services: {
      'ops-api': {
        platform: 'linux/amd64',
        networks: { default: null },
        ports: [{ host_ip: '127.0.0.1', published: '41234' }],
        environment: { OPS_ORIGIN: 'http://127.0.0.1:41234' },
      },
      migrate: {
        platform: 'linux/amd64',
        networks: { default: null },
        volumes: [
          {
            type: 'bind',
            target: '/run/secrets',
            source: resolve('.secrets'),
            read_only: true,
          },
        ],
      },
      console: {},
    },
    networks: { default: { name: 'rp-test_default' } },
    volumes: { pgdata: { name: 'rp-test_pgdata' } },
    secrets: { ops: { file: resolve('.secrets', 'ops') } },
  }
}
const convert = (spec) =>
  JSON.parse(
    model(
      JSON.stringify(spec),
      'rp-test',
      resolve('private', '.secrets'),
      '41234',
    ),
  )
it('isolates migration and service credentials and removes the broker UI', () => {
  const spec = convert(config())
  expect(spec.services.console).toBeUndefined()
  expect(spec.networks.default.internal).toBe(true)
  expect(spec.services.migrate.volumes[0].source).toBe(
    resolve('private', '.secrets'),
  )
  expect(spec.secrets.ops.file).toBe(resolve('private', '.secrets', 'ops'))
  expect(Object.keys(spec.services['ops-api'].networks)).toEqual([
    'default',
    'entry',
  ])
})
it.each([
  ['external data', (s) => (s.volumes.pgdata.external = true)],
  ['shared volume', (s) => (s.volumes.pgdata.name = 'other_pgdata')],
  [
    'published worker',
    (s) => (s.services.migrate.ports = [{ published: '8000' }]),
  ],
  [
    'public binding',
    (s) => (s.services['ops-api'].ports[0].host_ip = '0.0.0.0'),
  ],
  [
    'writable migration bind',
    (s) => (s.services.migrate.volumes[0].read_only = false),
  ],
  ['privileged worker', (s) => (s.services.migrate.privileged = true)],
  ['unrelated secrets', (s) => (s.secrets.ops.file = resolve('other', 'ops'))],
  ['host networking', (s) => (s.services.migrate.network_mode = 'host')],
])('rejects %s', (_, mutate) => {
  const spec = config()
  mutate(spec)
  expect(() => convert(spec)).toThrow()
})

it('bounds disposable services including the broker and database', () => {
  const spec = config()
  for (const name of ['redpanda', 'postgres'])
    spec.services[name] = {
      platform: 'linux/amd64',
      networks: { default: null },
    }
  const { services } = convert(spec)
  expect(services.redpanda.mem_limit).toBe('1536m')
  expect(services.postgres.mem_limit).toBe('768m')
  expect(services['ops-api'].mem_limit).toBe('384m')
  for (const service of Object.values(services)) {
    expect(service).toMatchObject({
      cpus: 1,
      pids_limit: 128,
      logging: {
        driver: 'json-file',
        options: { 'max-size': '5m', 'max-file': '2' },
      },
    })
  }
})

it.each(['linux/amd64', 'linux/arm64'])(
  'preserves a uniform %s platform',
  (platform) => {
    const spec = config()
    for (const service of Object.values(spec.services))
      service.platform = platform
    const { services } = convert(spec)
    for (const service of Object.values(services))
      expect(service.platform).toBe(platform)
  },
)

it.each(['linux/386', undefined, ''])(
  'rejects unsupported platform %s',
  (platform) => {
    const spec = config()
    spec.services.migrate.platform = platform
    expect(() => convert(spec)).toThrow('Unsupported sandbox platform')
  },
)

it('rejects mixed sandbox platforms before provisioning', () => {
  const spec = config()
  spec.services['ops-api'].platform = 'linux/arm64'
  expect(() => convert(spec)).toThrow('Mixed sandbox platforms')
})
it.each([
  ['docker API', (s) => (s.services.migrate.use_api_socket = true)],
  [
    'additional mount',
    (s) =>
      s.services.migrate.volumes.push({
        type: 'bind',
        source: '/var/run/docker.sock',
        read_only: true,
      }),
  ],
  ['host process namespace', (s) => (s.services.migrate.pid = 'host')],
  ['volume bind', (s) => (s.volumes.pgdata.driver_opts = { device: '/' })],
  [
    'unexpected port',
    (s) => (s.services.migrate.ports = [{ published: '8080' }]),
  ],
  ['public ops', (s) => (s.services['ops-api'].ports[0].host_ip = '0.0.0.0')],
  ['additional network', (s) => (s.networks.extra = { name: 'rp-test_extra' })],
])('blocks %s before creation', (_, change) => {
  const spec = config()
  change(spec)
  expect(() => convert(spec)).toThrow()
})
