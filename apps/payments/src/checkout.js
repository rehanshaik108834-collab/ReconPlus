import { setImmediate as nextTurn } from 'node:timers/promises'

/** @typedef {import('pg').Pool|import('pg').PoolClient} Database */
/** @typedef {{payload:import('@reconplus/contracts/index.js').Event,stream:string,topic:string,identity:{lock:string},response:unknown}} Checkout */
/** @typedef {{input:Checkout,resolve:(response:unknown)=>void,reject:(error:unknown)=>void}} Entry */

const limit = 8
/** @type {WeakMap<Database,Map<string,Entry[]>>} */
const queues = new WeakMap()

/** Only new merchant checkouts are eligible. Never share a transaction across
 * merchants or hold it open while waiting for the next arrival.
 * @param {Database} db @param {string} merchant @param {Checkout} input
 * @returns {Promise<unknown>} */
export function queueCheckout(db, merchant, input) {
  let merchants = queues.get(db)
  if (!merchants) {
    merchants = new Map()
    queues.set(db, merchants)
  }
  let group = merchants.get(merchant)
  if (!group) {
    group = []
    merchants.set(merchant, group)
    schedule(db, merchants, merchant, group).catch((error) => {
      for (const item of group ?? []) item.reject(error)
    })
  }
  const batch = group
  return new Promise((resolve, reject) => {
    batch.push({ input, resolve, reject })
    if (batch.length === limit) merchants.delete(merchant)
  })
}

/** @param {Database} db @param {Checkout} input */
async function single(db, { payload, stream, topic, identity, response }) {
  const {
    rows: [row],
  } = await db.query({
    name: 'admit-checkout',
    text: 'SELECT app.admit_attempt($1,$2,$3,1,NULL,$4,$5) AS response',
    values: [payload, stream, topic, identity, response],
  })
  return row.response
}

/** @param {Database} db @param {Map<string,Entry[]>} merchants @param {string} merchant @param {Entry[]} batch */
async function schedule(db, merchants, merchant, batch) {
  await nextTurn()
  if (merchants.get(merchant) === batch) merchants.delete(merchant)
  if (batch.length === 1) {
    batch[0].resolve(await single(db, batch[0].input))
    return
  }
  // Take idempotency locks in a stable order across replicas. Pair each result
  // with its original promise even when a saved checkout returns an older ID.
  batch.sort((a, b) => {
    const left = a.input.identity.lock
    const right = b.input.identity.lock
    return left < right ? -1 : left > right ? 1 : 0
  })
  try {
    const { rows } = await db.query({
      name: 'admit-checkouts',
      text: `SELECT app.admit_attempt(item->'payload',item->>'stream',item->>'topic',
              1,NULL,item->'identity',item->'response') AS response
            FROM jsonb_array_elements($1::jsonb) WITH ORDINALITY AS entries(item,position)
            ORDER BY position`,
      values: [JSON.stringify(batch.map((entry) => entry.input))],
    })
    if (rows.length !== batch.length) throw Error('Missing checkout result')
    rows.forEach((row, i) => batch[i].resolve(row.response))
  } catch (error) {
    // These server errors roll back the entire statement. Never retry a
    // transport error or an unknown commit outcome automatically.
    if (!(
      error instanceof Error &&
      'code' in error &&
      ['23505', 'RP001', '40001', '40P01'].includes(String(error.code))
    ))
      throw error
    await Promise.all(
      batch.map(async (entry) => {
        try {
          entry.resolve(await single(db, entry.input))
        } catch (failure) {
          entry.reject(failure)
        }
      }),
    )
  }
}
