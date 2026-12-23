import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { randomUUID } from 'node:crypto'
import { createServer } from 'node:net'
import { homedir } from 'node:os'
import { join, resolve } from 'node:path'
import {
  mkdir,
  readFile,
  readdir,
  rmdir,
  unlink,
  lstat,
  writeFile,
} from 'node:fs/promises'
import { seedBusiness } from './seed.mjs'
import { model } from './model.mjs'

const run = promisify(execFile)
const local = '127.0.0.1'
const projectPattern = /^rp-slot-[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/
async function listen(port) {
  const server = createServer((socket) => socket.destroy())
  await new Promise((ok, fail) =>
    server.once('error', fail).listen(port, local, ok),
  )
  return server
}
export async function freePort() {
  const server = await listen(0)
  const port = String(server.address().port)
  await new Promise((done) => server.close(done))
  return port
}
async function docker(args, port, input) {
  const cmd = run('docker', args, {
    timeout: 240000,
    windowsHide: true,
    env: { ...process.env, OPS_PORT: port },
  })
  cmd.child.stdin.on('error', () => {}) // The exit status reports an early Compose failure.
  cmd.child.stdin.end(input)
  return (await cmd).stdout.trim()
}
async function directory(path) {
  assert.ok(
    (await lstat(path)).isDirectory(),
    'Unexpected sandbox directory or link',
  )
}
async function removeSecrets(secrets) {
  try {
    await directory(secrets)
  } catch (e) {
    if (e.code === 'ENOENT') return
    throw e
  }
  for (const f of await readdir(secrets, { withFileTypes: true })) {
    assert.ok(
      f.isFile() && /^[a-z0-9_]+$/.test(f.name),
      'Unexpected credential entry',
    )
    await unlink(join(secrets, f.name))
  }
  await rmdir(secrets)
}
async function composeFor(project, secrets, port) {
  const config = await docker(
    [
      'compose',
      '-f',
      'compose.yaml',
      '-p',
      project,
      '--profile',
      'demo',
      'config',
      '--format',
      'json',
    ],
    port,
  )
  const spec = model(config, project, secrets, port)
  const compose = (...args) =>
    docker(
      ['compose', '-p', project, '-f', '-', '--profile', 'demo', ...args],
      port,
      spec,
    )
  return {
    compose,
    services: Object.keys(JSON.parse(spec).services).filter(
      (name) => name !== 'migrate',
    ),
  }
}
async function empty(project) {
  for (const resource of ['container', 'volume', 'network']) {
    const args = resource === 'container' ? ['-a'] : []
    if (
      await docker([
        resource,
        'ls',
        ...args,
        '-q',
        '--filter',
        'label=com.docker.compose.project=' + project,
      ])
    )
      return false
  }
  return true
}
// State lives outside the build context. The test namespace cannot adopt a live slot.
export function localDriver({ test = false, port: fixedPort } = {}) {
  const root = join(
    homedir(),
    test ? '.reconplus-sandbox-test' : '.reconplus-sandbox',
  )
  let lock
  const requireLock = () =>
    assert.ok(lock?.listening, 'Supervisor lock required')
  const daemon = async () => {
    const id = await docker(['info', '--format', '{{.ID}}'])
    assert.ok(id.length > 0, 'No Docker engine ID')
    return id
  }
  return {
    async lock() {
      assert.match(
        process.env.RECONPLUS_IMAGE_TAG ?? '',
        /^[\w][\w.-]{0,127}$/,
        'Set RECONPLUS_IMAGE_TAG to a built demo tag',
      )
      const server = await listen(test ? 41803 : 41802)
      try {
        await mkdir(root, { recursive: true, mode: 0o700 })
        await directory(root)
        lock = server
        return () => new Promise((done) => server.close(done))
      } catch (e) {
        server.close()
        throw e
      }
    },
    async create() {
      requireLock()
      assert.deepEqual(
        await readdir(root),
        [],
        'Cleanup required before provisioning',
      )
      const port = fixedPort ?? (await freePort())
      const project = 'rp-slot-' + randomUUID()
      const path = join(root, project)
      const secrets = join(path, '.secrets')
      const engine = await daemon()
      await mkdir(path, { mode: 0o700 })
      await run(process.execPath, [resolve('infra/secrets.mjs')], {
        cwd: path,
        windowsHide: true,
      })
      const { compose, services } = await composeFor(project, secrets, port)
      // Persist identity before any containers can be started. Never load Compose input from the journal.
      await writeFile(
        join(path, 'owner.json'),
        JSON.stringify({ engine, port }),
        { flag: 'wx', mode: 0o600, flush: true },
      )
      await compose(
        'up',
        '--no-build',
        '--pull',
        'never',
        '--wait',
        '--wait-timeout',
        '180',
      )
      return {
        origin: 'http://' + local + ':' + port,
        project,
        services,
        secrets,
      }
    },
    async merchant(env, signal, path, body, key, etag) {
      requireLock()
      const auth = await readFile(join(env.secrets, 'merchant_token'), 'utf8')
      const response = await fetch(env.origin + '/api/v1' + path, {
        method: body ? 'POST' : 'GET',
        headers: {
          authorization: 'Bearer ' + auth,
          connection: 'close',
          ...(body
            ? { 'content-type': 'application/json', 'idempotency-key': key }
            : {}),
          ...(etag ? { 'if-match': etag } : {}),
        },
        body: JSON.stringify(body),
        signal: AbortSignal.any([signal, AbortSignal.timeout(15000)]),
        redirect: 'error',
      })
      return {
        status: response.status,
        etag: response.headers.get('etag'),
        body: await response.json(),
      }
    },
    async viewer(env) {
      requireLock()
      const response = await fetch(env.origin + '/api/v1/sessions', {
        method: 'POST',
        headers: {
          origin: env.origin,
          'content-type': 'application/json',
          connection: 'close',
        },
        redirect: 'error',
        signal: AbortSignal.timeout(10000),
        body: JSON.stringify({
          username: 'viewer',
          password: await readFile(join(env.secrets, 'ops_viewer'), 'utf8'),
        }),
      })
      assert.equal(response.status, 200)
      assert.deepEqual((await response.json()).user.roles, ['viewer'])
      const cookie = response.headers.get('set-cookie')?.split(';')[0]
      if (!/^rp_session=[a-f0-9]{64}$/.test(cookie))
        throw Error('Invalid viewer session')
      return cookie
    },
    async seed(env) {
      requireLock()
      env.seedIds = await seedBusiness(env)
    },
    async verify(env) {
      requireLock()
      const rows = await docker([
        'ps',
        '--filter',
        'label=com.docker.compose.project=' + env.project,
        '--filter',
        'health=healthy',
        '--format',
        '{{.Label "com.docker.compose.service"}}',
      ])
      assert.deepEqual(
        rows.split(/\r?\n/).sort(),
        [...env.services].sort(),
        'Sandbox services are not healthy',
      )
      const response = await fetch(env.origin + '/health/ready', {
        headers: { connection: 'close' },
        redirect: 'error',
        signal: AbortSignal.timeout(5000),
      })
      assert.equal(response.status, 200)
      await response.body?.cancel()
    },
    async cleanup() {
      requireLock()
      for (const project of await readdir(root)) {
        assert.match(project, projectPattern)
        const path = join(root, project)
        await directory(path)
        const secrets = join(path, '.secrets')
        const owner = join(path, 'owner.json')
        const files = await readdir(path)
        assert.ok(files.every((n) => n === '.secrets' || n === 'owner.json'))
        if (files.includes('owner.json')) {
          assert.ok((await lstat(owner)).isFile())
          const { engine, port } = JSON.parse(await readFile(owner, 'utf8'))
          assert.equal(
            await daemon(),
            engine,
            'Docker engine changed, refusing to recycle',
          )
          assert.match(port, /^[1-9]\d{0,4}$/)
          if (!(await empty(project))) {
            await directory(secrets)
            const { compose } = await composeFor(project, secrets, port)
            await compose('down', '--volumes')
            assert.ok(await empty(project), 'Sandbox resources remain')
          }
          await unlink(owner)
        } else {
          // An interrupted secret setup has no containers. Missing evidence of ownership must never authorize deletion.
          assert.ok(await empty(project), 'Resource ownership record missing')
        }
        await removeSecrets(secrets)
        await rmdir(path)
      }
    },
  }
}
