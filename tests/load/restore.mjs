import assert from 'node:assert/strict'
import { round } from './stats.mjs'
import { owners } from './data.mjs'
import { randomBytes } from 'node:crypto'

// Only the private Compose test server is reachable here. Database identifiers
// and archive paths come from the fixed owner list, never from CLI arguments.
export async function restore({ compose, task, save, services }) {
  const pg = (...args) => compose('exec', '-T', 'postgres', ...args)
  const sql = (database, query) =>
    pg(
      'psql',
      '-X',
      '-v',
      'ON_ERROR_STOP=1',
      '-U',
      'postgres',
      '-At',
      '-d',
      database,
      '-c',
      query,
    ).trim()
  const file = (name) => '/tmp/' + name + '.dump'
  const dump = (name) =>
    pg('pg_dump', '-U', 'postgres', '-Fc', '-f', file(name), name + '_db')
  const start = performance.now()
  // Deliberately lag only the reconciliation checkpoint by one real order.
  dump('recon')
  const probe = await task('bench', 'probe')
  assert.equal(probe.admitted, 1)
  const live = await task('verify', 'checkpoint')
  const locks = sql(
    'postgres',
    "SELECT coalesce(sum(deadlocks),0) FROM pg_stat_database WHERE datname IN ('payments_db','intake_db','ledger_db','simulator_db','ops_db','recon_db')",
  )
  compose('stop', ...services)
  for (const name of owners) if (name !== 'recon') dump(name)
  const backupMs = round(performance.now() - start)
  const bytes = Object.fromEntries(
    owners.map((name) => [
      name,
      Number(pg('stat', '-c', '%s', file(name)).trim()),
    ]),
  )
  const begin = performance.now()
  const prefix = 'restored_' + randomBytes(4).toString('hex') + '_'
  for (const name of owners) {
    const target = prefix + name + '_db'
    sql(
      'postgres',
      'CREATE DATABASE ' + target + ' OWNER ' + name + '_migrator',
    )
    sql(
      'postgres',
      'REVOKE ALL ON DATABASE ' +
        target +
        ' FROM PUBLIC; GRANT CONNECT ON DATABASE ' +
        target +
        ' TO ' +
        name +
        '; ALTER ROLE ' +
        name +
        ' IN DATABASE ' +
        target +
        ' SET search_path=app',
    )
    pg(
      'pg_restore',
      '-U',
      'postgres',
      '--exit-on-error',
      '--single-transaction',
      '-d',
      target,
      file(name),
    )
    for (const table of ['migrations', 'service_migrations']) {
      const versions =
        'SELECT filename, checksum FROM metadata.' +
        table +
        ' ORDER BY filename'
      assert.equal(sql(target, versions), sql(name + '_db', versions))
    }
  }
  const restoreMs = round(performance.now() - begin)
  const replay = await task('replay', prefix)
  assert.deepEqual(replay.controls, live)
  const result = {
    databases: owners.length,
    bytes,
    backupAndProbeMs: backupMs,
    restoreMs,
    restoreAndVerifyMs: round(performance.now() - begin),
    deadlocks: Number(locks),
    ...replay,
  }
  save('restore', result)
  console.log('Restore verified', JSON.stringify(result))
}
