import { lstatSync, accessSync, constants } from 'node:fs'

export const socketPath = '/run/reconplus/guest.sock'

export function privateOrigin(directory = '/run/reconplus') {
  const origin = process.env.RECONPLUS_ORIGIN
  if (
    process.platform !== 'linux' ||
    !origin?.startsWith('https://') ||
    new URL(origin).origin !== origin
  )
    throw Error('Canonical Linux HTTPS origin required')
  const dir = lstatSync(directory)
  if (
    process.getuid() === 0 ||
    !dir.isDirectory() ||
    (dir.mode & 0o7777) !== 0o2750 ||
    dir.uid !== process.getuid() ||
    dir.gid === process.getgid()
  )
    throw Error('Expected a dedicated setgid socket directory')
  return origin
}

export function trustedRequest(req, origin) {
  const headers = req.headersDistinct
  return (
    req.headers.host === new URL(origin).host &&
    (!headers.origin || req.headers.origin === origin) &&
    [
      'host',
      'origin',
      'authorization',
      'cookie',
      'x-csrf-token',
      'sec-fetch-site',
      'idempotency-key',
      'content-type',
      'x-reconplus-guest',
    ].every((name) => (headers[name]?.length ?? 0) <= 1) &&
    !headers.authorization &&
    !headers['proxy-authorization'] &&
    (req.method === 'GET' || req.headers.origin === origin) &&
    (!req.headers['sec-fetch-site'] ||
      ['none', 'same-origin'].includes(req.headers['sec-fetch-site']) ||
      !req.url.startsWith('/api/'))
  )
}

export function checkEdgeIdentity(directory = '/run/reconplus') {
  if (process.platform !== 'linux' || process.getuid() === 0)
    throw Error('Unprivileged Linux edge required')
  const dir = lstatSync(directory)
  if (
    !dir.isDirectory() ||
    (dir.mode & 0o7777) !== 0o2750 ||
    dir.uid === process.getuid() ||
    !process.getgroups().includes(dir.gid)
  )
    throw Error('Separate edge user required')
  try {
    accessSync('/var/run/docker.sock', constants.W_OK)
  } catch (error) {
    if (['ENOENT', 'EACCES'].includes(error.code)) return
    throw error
  }
  throw Error('Docker access forbidden')
}
