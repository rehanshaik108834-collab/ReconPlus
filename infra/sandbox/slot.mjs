import { journey } from './journey.mjs'
import { experimentClient } from './experiments.mjs'
// One local supervisor owns the slot. Handles never go to the browser.
export class SandboxSlot {
  #driver
  #state = 'offline'
  #lease = null
  #environment = null
  #unlock
  #pending
  #closing
  constructor(driver) {
    this.#driver = driver
  }
  get state() {
    return this.#state
  }
  async #discard() {
    this.#lease = null
    this.#environment = null
    await this.#driver.cleanup()
  }
  async #warm() {
    try {
      this.#state = 'preparing'
      await this.#discard()
      if (this.#closing) return
      const environment = await this.#driver.create()
      await this.#driver.verify(environment)
      if (this.#closing) return
      this.#state = 'seeding'
      await this.#driver.seed(environment)
      if (this.#closing) return
      this.#environment = environment
      this.#state = 'ready'
    } catch (error) {
      this.#state = 'blocked'
      throw error
    }
  }
  async start() {
    if (this.#state !== 'offline' || this.#closing)
      throw Error('Supervisor already started')
    this.#state = 'starting'
    this.#pending = (async () => {
      try {
        this.#unlock = await this.#driver.lock()
        await this.#warm()
      } catch (error) {
        this.#state = 'blocked'
        throw error
      }
    })()
    await this.#pending
  }
  // Reserve before the first await so simultaneous arrivals cannot both win.
  async claim() {
    if (this.#state !== 'ready' || this.#closing) return null
    this.#state = 'checking'
    this.#pending = (async () => {
      try {
        await this.#driver.verify(this.#environment)
        if (this.#closing) return null
        this.#state = 'occupied'
        this.#lease = Object.freeze({ origin: this.#environment.origin })
        return this.#lease
      } catch (error) {
        this.#state = 'blocked'
        throw error
      }
    })()
    return this.#pending
  }
  journey(lease, signal) {
    if (!this.owns(lease)) throw Error('Inactive sandbox lease')
    return journey(this.#environment, signal, (...args) =>
      this.merchant(lease, signal, ...args),
    )
  }
  experiments(lease, signal) {
    if (!this.owns(lease)) throw Error('Inactive sandbox lease')
    return experimentClient(this.#environment, signal)
  }
  seedIds(lease) {
    if (!this.owns(lease)) throw Error('Inactive sandbox lease')
    return this.#environment.seedIds
  }
  async merchant(lease, signal, ...args) {
    if (!this.owns(lease)) throw Error('Inactive sandbox lease')
    return this.#driver.merchant(this.#environment, signal, ...args)
  }
  async viewer(lease) {
    if (!this.owns(lease)) throw Error('Inactive sandbox lease')
    return this.#driver.viewer(this.#environment)
  }
  owns(lease) {
    return (
      !!lease &&
      !this.#closing &&
      this.#state === 'occupied' &&
      this.#lease === lease
    )
  }
  async release(lease) {
    if (!this.owns(lease)) throw Error('Inactive sandbox lease')
    this.#pending = this.#warm()
    await this.#pending
  }
  stop() {
    if (!this.#closing) this.#closing = this.#shutdown()
    return this.#closing
  }
  async #shutdown() {
    await this.#pending?.catch(() => {})
    this.#state = 'stopping'
    try {
      if (this.#unlock) await this.#discard()
      this.#state = 'closed'
    } catch (error) {
      this.#state = 'blocked'
      throw error
    } finally {
      await this.#unlock?.()
    }
  }
}
