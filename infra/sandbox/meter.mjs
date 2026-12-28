import { readFileSync, writeFileSync, renameSync } from 'node:fs'
import { pathToFileURL } from 'node:url'

// Count all transmitted bytes on a dedicated Linux host, including retries.
// The baseline and boot ID are captured once before an approved window.
export function estimate(config, boot, tx, now) {
  const { start, end, baseTx, bootId, hourlyPaise, gibPaise, fixedPaise } =
    config
  if (
    !bootId ||
    bootId !== boot ||
    ![start, end, baseTx, hourlyPaise, gibPaise, fixedPaise, tx, now].every(
      (n) => Number.isSafeInteger(n) && n >= 0,
    ) ||
    now < start ||
    now >= end ||
    !hourlyPaise ||
    !gibPaise ||
    tx < baseTx
  )
    throw Error('Invalid meter input')
  const bytes = tx - baseTx
  const paise =
    fixedPaise +
    Math.ceil(((now - start) * hourlyPaise) / 3600000) +
    Math.ceil((bytes * gibPaise) / 2 ** 30)
  if (!Number.isSafeInteger(paise)) throw Error('Invalid estimate')
  return { at: now, bytes, paise }
}

if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(process.argv[1]).href
) {
  const read = (path) => readFileSync(path, 'utf8').trim()
  const config = JSON.parse(read('/etc/reconplus/allowance.json'))
  if (!/^[a-zA-Z0-9_-]{1,15}$/.test(config.device))
    throw Error('Invalid interface')
  const path = '/etc/reconplus/usage.json'
  let last
  function publish() {
    const raw = read('/sys/class/net/' + config.device + '/statistics/tx_bytes')
    if (!/^\d+$/.test(raw)) throw Error('Missing network sample')
    const sample = estimate(
      config,
      read('/proc/sys/kernel/random/boot_id'),
      Number(raw),
      Date.now(),
    )
    if (last && (sample.bytes < last.bytes || sample.at < last.at))
      throw Error('Meter regression')
    writeFileSync(path + '.tmp', JSON.stringify(sample), { mode: 0o644 })
    renameSync(path + '.tmp', path)
    last = sample
  }
  publish()
  setInterval(publish, 10000)
}
