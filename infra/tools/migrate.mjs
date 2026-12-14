import { createHash } from 'node:crypto'
import { readdirSync, readFileSync } from 'node:fs'
import { owners } from './owners.mjs'
import { connect, password, transaction } from './db.mjs'
import { encodePassword } from './argon.mjs'

function readMigrations(directory) {
  const files = readdirSync(directory)
    .filter((f) => f.endsWith('.sql'))
    .sort()
  if (
    !files.length ||
    files.some(
      (file, i) =>
        !/^\d{4}_[a-z0-9_]+\.sql$/.test(file) ||
        file.slice(0, 4) === files[i - 1]?.slice(0, 4),
    )
  )
    throw new Error('Expected unique numbered SQL migrations')
  return files.map((file) => {
    const sql = readFileSync(directory + '/' + file, 'utf8').replaceAll(
      '\r\n',
      '\n',
    )
    return { file, sql, hash: createHash('sha256').update(sql).digest('hex') }
  })
}
const shared = readMigrations('/migrations')

async function provision(admin, name) {
  const db = name + '_db'
  const owner = name + '_migrator'
  // Identifiers are derived exclusively from the fixed owner list.
  for (const role of [name, owner]) {
    if (
      !(await admin.query('SELECT 1 FROM pg_roles WHERE rolname=$1', [role]))
        .rowCount
    ) {
      await admin.query(
        `CREATE ROLE ${role} LOGIN PASSWORD '${password(role)}'`,
      )
    }
  }
  if (
    !(await admin.query('SELECT 1 FROM pg_database WHERE datname=$1', [db]))
      .rowCount
  ) {
    await admin.query(`CREATE DATABASE ${db} OWNER ${owner}`)
  }
  await admin.query(
    `REVOKE ALL ON DATABASE ${db} FROM PUBLIC; GRANT CONNECT ON DATABASE ${db} TO ${name}; ALTER ROLE ${name} IN DATABASE ${db} SET search_path=app`,
  )
  const client = await connect(owner, db)
  try {
    await client.query(
      'CREATE SCHEMA IF NOT EXISTS metadata; CREATE TABLE IF NOT EXISTS metadata.migrations (filename text PRIMARY KEY, checksum text NOT NULL, applied_at timestamptz NOT NULL DEFAULT now())',
    )
    await apply(client, db, 'migrations', shared)
    if (
      ['simulator', 'payments', 'intake', 'ledger', 'recon', 'ops'].includes(
        name,
      )
    ) {
      await client.query(
        'CREATE TABLE IF NOT EXISTS metadata.service_migrations (LIKE metadata.migrations INCLUDING ALL)',
      )
      await apply(
        client,
        db,
        'service_migrations',
        readMigrations('/' + name + '-migrations'),
      )
    }
    if (name === 'ops') {
      await transaction(client, async () => {
        for (const role of ['viewer', 'operator', 'finance', 'admin']) {
          const existing = await client.query(
            'SELECT id FROM app.users WHERE username=$1',
            [role],
          )
          if (existing.rowCount) continue
          const digest = await encodePassword(password('ops_' + role))
          await client.query(
            `WITH added AS (INSERT INTO app.users(username,password_hash) VALUES($1,$2) RETURNING id)
          INSERT INTO app.user_roles SELECT id,$1 FROM added`,
            [role, digest],
          )
        }
      })
    }
    if (name === 'payments') {
      const digest = createHash('sha256')
        .update(password('merchant_token'))
        .digest('hex')
      await client.query(
        "INSERT INTO app.merchants(id,credential_hash) VALUES('demo',$1) ON CONFLICT(id) DO UPDATE SET credential_hash=excluded.credential_hash WHERE merchants.credential_hash<>excluded.credential_hash",
        [digest],
      )
    }
    await client.query(`GRANT USAGE ON SCHEMA app TO ${name}`)
  } finally {
    await client.end()
  }
}

async function apply(client, db, history, migrations) {
  const { rows } = await client.query(
    `SELECT * FROM metadata.${history} ORDER BY filename`,
  )
  for (const [index, row] of rows.entries()) {
    if (
      row.filename !== migrations[index]?.file ||
      row.checksum !== migrations[index]?.hash
    )
      throw new Error(db + ' migration history changed: ' + row.filename)
  }
  for (const { file, sql, hash } of migrations.slice(rows.length)) {
    await transaction(client, async () => {
      await client.query(sql)
      await client.query(
        `INSERT INTO metadata.${history}(filename,checksum) VALUES ($1,$2)`,
        [file, hash],
      )
    })
  }
  console.log(
    db,
    history,
    migrations.length - rows.length,
    'applied,',
    rows.length,
    'unchanged',
  )
}

const admin = await connect('postgres', 'postgres')
try {
  await admin.query("SELECT pg_advisory_lock(hashtext('reconplus:provision'))")
  await admin.query(
    'REVOKE CONNECT ON DATABASE postgres, template1 FROM PUBLIC',
  )
  for (const name of owners) await provision(admin, name)
} finally {
  await admin.end()
}
