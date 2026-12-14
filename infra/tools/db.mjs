import pg from 'pg'
import { readFileSync } from 'node:fs'

export function password(user) {
  const value = readFileSync('/run/secrets/' + user, 'utf8')
  if (!/^[0-9a-f]{64}$/.test(value))
    throw new Error('Invalid credential for ' + user)
  return value
}

export async function connect(user, database, secret = password(user)) {
  const client = new pg.Client({
    host: 'postgres',
    database,
    user,
    password: secret,
    connectionTimeoutMillis: 5000,
  })
  await client.connect()
  return client
}

export async function transaction(client, work) {
  await client.query('BEGIN')
  try {
    await work()
    await client.query('COMMIT')
  } catch (error) {
    await client.query('ROLLBACK')
    throw error
  }
}
