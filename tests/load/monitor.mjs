import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { setTimeout as delay } from 'node:timers/promises'
import { appendFileSync } from 'node:fs'
import { freemem } from 'node:os'
import { round } from './stats.mjs'
const run = promisify(execFile)
export function monitor(project, dir, ids) {
  const controller = new AbortController()
  async function collect() {
    const measurements = []
    while (!controller.signal.aborted) {
      try {
        const { stdout } = await run(
          'docker',
          ['stats', '--no-stream', '--format', '{{json .}}', ...ids],
          { timeout: 20000 },
        )
        const containers = stdout
          .trim()
          .split(/\r?\n/)
          .map((line) => {
            const stat = JSON.parse(line)
            const [, size, unit] = stat.MemUsage.match(/^([\d.]+)([KMGT]iB|B)/i)
            const mib =
              Number(size) *
              {
                B: 1 / 1048576,
                KiB: 1 / 1024,
                MiB: 1,
                GiB: 1024,
                TiB: 1048576,
              }[unit]
            if (!Number.isFinite(mib)) throw Error('Unrecognized memory unit')
            return {
              name: stat.Name.replace(project + '-', ''),
              mib: round(mib),
              cpu: parseFloat(stat.CPUPerc),
            }
          })
        const total = (field) =>
          round(containers.reduce((s, row) => s + row[field], 0))
        const sample = {
          at: Date.now(),
          hostFreeMiB: round(freemem() / 1048576),
          cpu: total('cpu'),
          mib: total('mib'),
          containers,
        }
        appendFileSync(dir + '/resources.jsonl', JSON.stringify(sample) + '\n')
        measurements.push(sample)
      } catch (e) {
        console.error('Resource sample missed', e.code ?? 'timeout')
      }
      await delay(15000, undefined, { signal: controller.signal }).catch(
        () => {},
      )
    }
    return measurements
  }
  const finish = collect()
  return () => {
    controller.abort()
    return finish
  }
}
