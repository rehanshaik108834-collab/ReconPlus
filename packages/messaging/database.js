import pg from 'pg'

/** @param {import('pg').PoolConfig} config @param {(error:Error)=>void} onError */
export function pool(config, onError) {
  const db = new pg.Pool({
    max: 5,
    connectionTimeoutMillis: 5000,
    idleTimeoutMillis: 30000,
    statement_timeout: 15000,
    lock_timeout: 3000,
    ...config,
  })
  db.on('error', onError)
  return db
}

/** @template T @param {pg.Pool} db @param {(client:pg.PoolClient)=>Promise<T>} work */
export async function transaction(db, work) {
  const client = await db.connect()
  let discard = false
  try {
    await client.query('BEGIN')
    const result = await work(client)
    const end = await client.query('COMMIT')
    if (end.command !== 'COMMIT') throw new Error('Transaction aborted')
    return result
  } catch (error) {
    try {
      await client.query('ROLLBACK')
    } catch (rollback) {
      discard = true
      throw new AggregateError(
        [error, rollback],
        'Transaction and rollback failed',
        { cause: rollback },
      )
    }
    throw error
  } finally {
    client.release(discard)
  }
}
