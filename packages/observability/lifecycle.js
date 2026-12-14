/** @param {Array<(signal:AbortSignal)=>Promise<void>>} checks @param {number} [timeoutMs] */
export function lifecycle(checks, timeoutMs = 2000) {
  let draining = false
  /** @type {Promise<void>|undefined} */
  let closed
  /** @param {import('express').Express} app */
  function mount(app) {
    app.get('/health/live', (_req, res) => res.json({ live: true }))
    app.get('/health/ready', async (_req, res) => {
      const signal = AbortSignal.timeout(timeoutMs)
      let ready = false
      if (!draining) {
        try {
          await Promise.race([
            Promise.all(checks.map((check) => check(signal))),
            new Promise((_, reject) =>
              signal.addEventListener('abort', () => reject(signal.reason), {
                once: true,
              }),
            ),
          ])
          ready = !draining
        } catch {
          ready = false
        }
      }
      res.status(ready ? 200 : 503).json({ ready })
    })
  }
  /** @param {Array<()=>Promise<void>>} steps Ordered stop, drain and close callbacks. */
  function shutdown(steps) {
    draining = true
    return (closed ??= Promise.resolve().then(async () => {
      const errors = []
      for (const step of steps)
        try {
          await step()
        } catch (error) {
          errors.push(error)
        }
      if (errors.length) throw new AggregateError(errors, 'Shutdown failed')
    }))
  }
  return { mount, shutdown, accepting: () => !draining }
}
