import { once } from 'node:events'
import { chmod } from 'node:fs/promises'
import { createServer, get } from 'node:http'
import assert from 'node:assert/strict'
import { join } from 'node:path'
import {
  privateOrigin,
  checkEdgeIdentity,
} from '../../infra/sandbox/boundary.mjs'

const [, , role, dir] = process.argv
const socketPath = join(dir, 'guest.sock')
if (role === 'owner') {
  process.env.RECONPLUS_ORIGIN = 'https://localhost'
  assert.throws(() => checkEdgeIdentity(dir))
  assert.equal(privateOrigin(dir), 'https://localhost')
  const server = createServer((_req, res) => res.end('ready')).listen(
    socketPath,
  )
  await once(server, 'listening')
  await chmod(socketPath, 0o660)
  setTimeout(() => server.close(), 15000).unref()
  console.log('owner ready')
} else {
  if (role === 'edge') checkEdgeIdentity(dir)
  else assert.throws(() => checkEdgeIdentity(dir))
  assert.throws(() => privateOrigin(dir))
  const outcome = await new Promise((resolve) => {
    get({ socketPath, path: '/' }, (res) => {
      res.resume()
      resolve(res.statusCode)
    }).on('error', (err) => resolve(err.code))
  })
  assert.equal(outcome, role === 'edge' ? 200 : 'EACCES')
  console.log(role, outcome)
}
