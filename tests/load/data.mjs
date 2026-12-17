import { readFileSync } from 'node:fs'
import { pool } from '@reconplus/messaging/database.js'
import { setTimeout as sleep } from 'node:timers/promises'
export const owners = [
  'payments',
  'simulator',
  'intake',
  'ledger',
  'recon',
  'ops',
]
export const secret = (name) => readFileSync('/run/secrets/' + name, 'utf8')
export function databases(prefix = '') {
  return Object.fromEntries(
    owners.map((user) => [
      user,
      pool(
        {
          host: 'postgres',
          user,
          database: prefix + user + '_db',
          password: secret(user),
          max: 2,
          idleTimeoutMillis: 0,
          connectionTimeoutMillis: 30000,
        },
        () => console.error('lost connection', user),
      ),
    ]),
  )
}
export const close = (db) => Promise.all(Object.values(db).map((p) => p.end()))
export async function until(probe, ms = 180000) {
  const start = performance.now()
  while (true) {
    const result = await probe()
    if (result) return result
    if (performance.now() - start > ms)
      throw Error('Timed out waiting for convergence')
    await sleep(500)
  }
}
export async function counts(db) {
  const [payments, gateway, intake, ledger, recon, locks] = await Promise.all([
    db.payments
      .query(`SELECT count(*)::int AS total,count(*) filter(where status='CAPTURED')::int AS captured,
 coalesce(extract(epoch from now()-min(created_at) filter(where status in ('PENDING','CREATED'))),0)::float as oldest FROM app.attempts`),
    db.simulator.query(
      "SELECT count(*) FILTER (WHERE state='SENT')::int AS sent,count(*) FILTER (WHERE state='EXHAUSTED')::int AS exhausted FROM app.deliveries",
    ),
    db.intake.query('SELECT count(*)::int AS receipts FROM app.receipts'),
    db.ledger.query(
      'SELECT count(*)::int AS journals FROM app.journals WHERE sealed',
    ),
    db.recon.query(
      'SELECT (SELECT count(*)::int FROM app.movements) AS movements,(SELECT count(*)::int FROM app.journal_facts) AS facts',
    ),
    db.payments.query(`SELECT
      (SELECT count(*)::int FROM pg_locks WHERE NOT granted) AS waiting,
      sum(writes)::float AS "walWrites",sum(write_bytes)::float AS "walBytes",
      sum(write_time+coalesce(fsync_time,0))::float AS "walIoMs"
      FROM pg_stat_io WHERE object='wal'`),
  ])
  return Object.assign(
    {},
    ...[payments, gateway, intake, ledger, recon, locks].map((r) => r.rows[0]),
  )
}
export async function drain(db, expected, drops = 0) {
  const start = performance.now()
  let logged = 0
  return until(async () => {
    const c = await counts(db)
    if (
      c.total === expected &&
      c.captured === expected &&
      c.sent + c.exhausted === expected - drops &&
      c.receipts >= c.sent &&
      c.receipts <= expected - drops &&
      c.journals === expected * 2 &&
      c.movements === expected &&
      c.facts === expected * 2
    )
      return c
    if (performance.now() - start > logged + 10000) {
      logged += 10000
      console.log('draining', c)
    }
  }, 900000)
}
