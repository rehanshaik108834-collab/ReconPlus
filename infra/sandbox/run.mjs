import { privateGuard } from './resilience.mjs'
import { privateOrigin, socketPath } from './boundary.mjs'
import { chmod } from 'node:fs/promises'
import { restrictServer } from './limits.mjs'
import { gateway } from './guest.mjs'
import { once } from 'node:events'
import { localDriver } from './docker.mjs'
import { SandboxSlot } from './slot.mjs'

async function main() {
  const driver = localDriver()
  const slot = new SandboxSlot(driver)
  const stop = Promise.withResolvers()
  for (const signal of ['SIGINT', 'SIGTERM', 'SIGBREAK'])
    process.once(signal, () => stop.resolve())
  if (process.argv[2] === '--cleanup') {
    const unlock = await driver.lock()
    try {
      await driver.cleanup()
    } finally {
      await unlock()
    }
  } else {
    const isolated = process.argv[2] === '--private'
    if (
      !isolated &&
      (process.argv[2] ||
        process.env.NODE_ENV === 'production' ||
        process.env.RECONPLUS_ORIGIN)
    )
      throw Error('Use --private for isolated mode')
    const origin = isolated ? privateOrigin() : 'http://127.0.0.1:41804'
    const meter = isolated ? privateGuard() : undefined
    if (meter && !['open', 'warning'].includes(meter()))
      throw Error('No admission allowance')
    const guest = gateway(slot, origin, undefined, undefined, meter)
    let previous
    const watch = isolated
      ? setInterval(() => {
          const health = guest.status()
          const summary = JSON.stringify(health)
          if (previous !== summary) {
            console.log(summary)
            previous = summary
          }
          if (health.closed) {
            guest.close()
            stop.resolve()
          }
        }, 1000)
      : undefined
    const server = isolated
      ? guest.app.listen(socketPath)
      : guest.app.listen(41804, '127.0.0.1')
    restrictServer(server)
    try {
      await once(server, 'listening')
      if (isolated) await chmod(socketPath, 0o660)
      console.log(
        'Guest story available at ' + origin + ' while the sandbox prepares.',
      )
      await slot.start()
      console.log('Guest sandbox ready. Press Ctrl+C to clean up.')
      await stop.promise
    } finally {
      clearInterval(watch)
      server.close()
      server.closeAllConnections()
      guest.close()
      await slot.stop()
    }
  }
  console.log('Sandbox cleanup verified.')
}
try {
  await main()
} catch (e) {
  if (
    process.argv[2] !== '--private' &&
    process.env.NODE_ENV !== 'production' &&
    !process.env.RECONPLUS_ORIGIN
  )
    throw e
  console.error('Private supervisor failed. Verify configuration and cleanup.')
  process.exitCode = 1
}
