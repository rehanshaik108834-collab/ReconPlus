import { expect, it, vi } from 'vitest'
import { SandboxSlot } from '../../infra/sandbox/slot.mjs'
function fixture() {
  const unlock = vi.fn()
  const driver = {
    lock: vi.fn(async () => unlock),
    cleanup: vi.fn(async () => {}),
    create: vi.fn(async () => ({
      origin: 'http://127.0.0.1:45678',
      secret: 'server only',
    })),
    seed: vi.fn(async () => {}),
    verify: vi.fn(async () => {}),
  }
  return { slot: new SandboxSlot(driver), driver, unlock }
}
it('recovers first, verifies before admission and reserves exactly once', async () => {
  const { slot, driver, unlock } = fixture()
  expect(await slot.claim()).toBeNull()
  await slot.start()
  expect(driver.cleanup).toHaveBeenCalledBefore(driver.create)
  expect(driver.verify).toHaveBeenCalledBefore(driver.seed)
  expect(driver.seed).toHaveBeenCalledOnce()
  const [a, b] = await Promise.all([slot.claim(), slot.claim()])
  expect(b).toBeNull()
  expect(Object.keys(a)).toEqual(['origin'])
  expect(slot.owns({ ...a })).toBe(false)
  const replacement = slot.release(a)
  expect(slot.owns(a)).toBe(false)
  expect(await slot.claim()).toBeNull()
  await replacement
  expect(driver.seed).toHaveBeenCalledTimes(2)
  const next = await slot.claim()
  await expect(slot.release(a)).rejects.toThrow('Inactive')
  expect(slot.owns(next)).toBe(true)
  await Promise.all([slot.stop(), slot.stop()])
  expect(slot.owns(next)).toBe(false)
  expect(driver.cleanup).toHaveBeenCalledTimes(3)
  expect(unlock).toHaveBeenCalledOnce()
  expect(slot.state).toBe('closed')
})
it('never cleans another running supervisor on lock contention', async () => {
  const { slot, driver } = fixture()
  driver.lock.mockRejectedValueOnce(Error('busy'))
  await expect(slot.start()).rejects.toThrow('busy')
  await slot.stop()
  expect(driver.cleanup).not.toHaveBeenCalled()
})
it.each(['cleanup', 'create', 'verify', 'seed'])(
  'blocks admission on %s failure',
  async (op) => {
    const { slot, driver } = fixture()
    driver[op].mockRejectedValueOnce(Error('failed'))
    await expect(slot.start()).rejects.toThrow('failed')
    expect(slot.state).toBe('blocked')
    expect(await slot.claim()).toBeNull()
    if (op === 'cleanup') expect(driver.create).not.toHaveBeenCalled()
    await slot.stop()
    expect(driver.cleanup).toHaveBeenCalledTimes(2)
  },
)
it('does not replace a generation if removal fails', async () => {
  const { slot, driver } = fixture()
  await slot.start()
  const lease = await slot.claim()
  driver.cleanup.mockRejectedValueOnce(Error('volume busy'))
  await expect(slot.release(lease)).rejects.toThrow('volume busy')
  expect(slot.owns(lease)).toBe(false)
  expect(await slot.claim()).toBeNull()
  expect(driver.create).toHaveBeenCalledOnce()
  await slot.stop()
})
it('rejects a slot that became unhealthy after prewarming', async () => {
  const { slot, driver } = fixture()
  await slot.start()
  driver.verify.mockRejectedValueOnce(Error('unhealthy'))
  await expect(slot.claim()).rejects.toThrow('unhealthy')
  expect(slot.state).toBe('blocked')
  await slot.stop()
})
it('waits for an interrupted start before cleanup and never admits', async () => {
  const { slot, driver } = fixture()
  const deferred = Promise.withResolvers()
  driver.create.mockReturnValueOnce(deferred.promise)
  const preparing = slot.start()
  await vi.waitFor(() => expect(driver.create).toHaveBeenCalledOnce())
  const stopping = slot.stop()
  deferred.resolve({ origin: 'http://127.0.0.1:12345' })
  await Promise.all([preparing, stopping])
  expect(await slot.claim()).toBeNull()
  expect(driver.cleanup).toHaveBeenCalledTimes(2)
  expect(slot.state).toBe('closed')
})

it('withholds the slot until financial checks complete', async () => {
  const { slot, driver } = fixture()
  const gate = Promise.withResolvers()
  driver.seed.mockReturnValueOnce(gate.promise)
  const preparing = slot.start()
  await vi.waitFor(() => expect(slot.state).toBe('seeding'))
  expect(await slot.claim()).toBeNull()
  gate.resolve()
  await preparing
  expect(slot.state).toBe('ready')
  await slot.stop()
})
