import { spawnSync } from 'node:child_process'
import {
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { resolve } from 'node:path'
import { expect, test } from 'vitest'

test('local credentials are distinct, stable and never silently replaced', () => {
  const cwd = mkdtempSync(resolve(tmpdir(), 'reconplus-secrets-'))
  const dir = resolve(cwd, '.secrets')
  const generate = () =>
    spawnSync(process.execPath, [resolve('infra/secrets.mjs')], { cwd })
  try {
    expect(generate().status).toBe(0)
    const values = () =>
      readdirSync(dir).map((name) => readFileSync(resolve(dir, name), 'utf8'))
    const original = values()
    expect(readdirSync(dir)).toEqual(
      expect.arrayContaining([
        'recon_reader',
        'recon_finance',
        'recon_operator',
        'recon_recovery',
        'movement_controls',
        'ops_viewer',
        'ops_operator',
        'ops_finance',
        'ops_admin',
        'payments_insights',
        'intake_insights',
        'demo_bursts',
      ]),
    )
    expect(original).toHaveLength(34)
    expect(new Set(original).size).toBe(original.length)
    expect(generate().status).toBe(0)
    expect(values()).toEqual(original)
    const file = resolve(dir, 'payments')
    writeFileSync(file, 'invalid')
    expect(generate().status).not.toBe(0)
    expect(readFileSync(file, 'utf8')).toBe('invalid')
  } finally {
    rmSync(cwd, { recursive: true, force: true })
  }
})
