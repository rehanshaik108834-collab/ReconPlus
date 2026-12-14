import { readFileSync, readdirSync, realpathSync } from 'node:fs'
import { createRequire } from 'node:module'
import { resolve } from 'node:path'
import { parseEnv } from 'node:util'
import { expect, test } from 'vitest'

const require = createRequire(import.meta.url)

for (const group of ['apps', 'packages']) {
  const directories = readdirSync(group, { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .map((entry) => entry.name)

  test(`${group} has registered workspaces`, () => {
    expect(directories.length).toBeGreaterThan(0)
  })

  test.each(directories)(
    `${group}/%s resolves as a private ESM workspace`,
    (name) => {
      const manifest = resolve(group, name, 'package.json')
      const specifier = `@reconplus/${name}`
      expect(JSON.parse(readFileSync(manifest, 'utf8'))).toMatchObject({
        name: specifier,
        private: true,
        type: 'module',
      })
      expect(realpathSync(require.resolve(`${specifier}/package.json`))).toBe(
        realpathSync(manifest),
      )
    },
  )
}

test('the foundation environment example needs no credentials', () => {
  expect(parseEnv(readFileSync('.env.example', 'utf8'))).toEqual({
    NODE_ENV: 'development',
    OPS_PORT: '4000',
  })
})
