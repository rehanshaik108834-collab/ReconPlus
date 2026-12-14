/** Deterministic time and jitter for tests. */
export function fixtures(seed = 1, start = Date.UTC(2026, 0, 1)) {
  let time = start
  return {
    now: () => time,
    advance(ms = 1) {
      if (!Number.isSafeInteger(ms) || ms < 0)
        throw new RangeError('Invalid elapsed time')
      time += ms
    },
    random() {
      seed = (Math.imul(1664525, seed) + 1013904223) >>> 0
      return seed / 2 ** 32
    },
  }
}
