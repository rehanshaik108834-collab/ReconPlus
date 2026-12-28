import { randomBytes } from 'node:crypto'
import { readFileSync } from 'node:fs'

// The independent meter publishes cumulative integer counters atomically.
// Allowances and the absolute stop time are fixed at process startup.
export function guard({ start, end, bytes, paise }, read, now = Date.now) {
  if (
    ![start, end, bytes, paise].every(
      (v) => Number.isSafeInteger(v) && v > 0,
    ) ||
    start >= end
  )
    throw Error('Invalid sandbox limits')
  let previousTime = start
  let last,
    closed = false
  return () => {
    if (closed) return 'closed'
    const time = now()
    try {
      const sample = read()
      if (
        !Number.isSafeInteger(time) ||
        time < previousTime ||
        time >= end ||
        !['at', 'bytes', 'paise'].every(
          (k) =>
            Number.isSafeInteger(sample[k]) &&
            sample[k] >= 0 &&
            (!last || sample[k] >= last[k]),
        ) ||
        sample.at < start ||
        sample.at > time ||
        time - sample.at >= 60000
      )
        throw Error()
      previousTime = time
      last = { ...sample }
      const fraction = Math.max(
        (time - start) / (end - start),
        sample.bytes / bytes,
        sample.paise / paise,
      )
      if (fraction < 0.9)
        return fraction >= 0.75 ? 'drain' : fraction >= 0.5 ? 'warning' : 'open'
    } catch {
      // Missing, stale or invalid telemetry closes this supervisor generation.
    }
    closed = true
    return 'closed'
  }
}
export function privateGuard() {
  const read = (name) =>
    JSON.parse(readFileSync('/etc/reconplus/' + name + '.json', 'utf8'))
  return guard(read('allowance'), () => read('usage'))
}

export function waitingRoom(now) {
  const tickets = new Map()
  function prune() {
    for (const [id, expiry] of tickets) if (now() >= expiry) tickets.delete(id)
  }
  return {
    get size() {
      prune()
      return tickets.size
    },
    leave(id) {
      tickets.delete(id)
    },
    clear() {
      tickets.clear()
    },
    turn(id, ready) {
      prune()
      if (ready && (!tickets.size || tickets.keys().next().value === id))
        return null
      if (!tickets.has(id)) {
        if (tickets.size >= 3) return { full: true }
        id = randomBytes(32).toString('hex')
      }
      tickets.set(id, now() + 60000)
      return { id, position: [...tickets.keys()].indexOf(id) + 1 }
    },
  }
}
