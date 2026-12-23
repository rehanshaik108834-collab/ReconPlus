import { restrictServer } from './limits.mjs'
import { gateway } from './guest.mjs'
import { once } from 'node:events'
import { localDriver } from './docker.mjs'
import { SandboxSlot } from './slot.mjs'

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
  const origin = 'http://127.0.0.1:41804'
  const guest = gateway(slot, origin)
  const server = guest.app.listen(41804, '127.0.0.1')
  restrictServer(server)
  try {
    await once(server, 'listening')
    console.log(
      'Guest story available at ' + origin + ' while the sandbox prepares.',
    )
    await slot.start()
    console.log('Guest sandbox ready. Press Ctrl+C to clean up.')
    await stop.promise
  } finally {
    server.close()
    server.closeAllConnections()
    guest.close()
    await slot.stop()
  }
}
console.log('Sandbox cleanup verified.')
