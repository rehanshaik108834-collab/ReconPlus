import assert from 'node:assert/strict'
import {
  handleDelivery,
  consumerName,
} from '../../apps/reconciliation/src/events.js'
import { databases, close } from './data.mjs'
import { verify } from './verify.mjs'

const prefix = process.argv[2]
assert.match(prefix, /^restored_[a-f0-9]{8}_$/)
const db = databases(prefix)
try {
  const ids = async (owner) =>
    (
      await db[owner].query(
        'SELECT event_id FROM app.outbox WHERE published_at IS NOT NULL ORDER BY event_id',
      )
    ).rows.map((r) => r.event_id)
  const checkpoint = await db.recon.query(
    'SELECT event_id FROM app.inbox WHERE consumer=$1',
    [consumerName],
  )
  const present = new Set(checkpoint.rows.map((r) => r.event_id))
  const initial = present.size
  const missing = []
  for (const owner of ['payments', 'ledger']) {
    const events = await ids(owner)
    const gap = events.filter((id) => !present.has(id))
    assert.equal(gap.length, owner === 'payments' ? 3 : 2)
    for (const id of events) present.delete(id)
    const { rows } = await db[owner].query(
      'SELECT partition_key,topic,payload FROM app.outbox WHERE event_id=ANY($1::uuid[]) ORDER BY sequence,created_at,event_id',
      [gap],
    )
    missing.push(...rows)
  }
  assert.equal(present.size, 0)
  // These offsets refer to the isolated archive segment. Never advance live broker offsets.
  for (let pass = 0; pass < 2; pass++) {
    for (const [i, fact] of missing.entries()) {
      const delivery = {
        topic: fact.topic,
        partition: 0,
        message: {
          key: Buffer.from(fact.partition_key),
          value: Buffer.from(JSON.stringify(fact.payload)),
          offset: String(i),
        },
      }
      const result = await handleDelivery(db.recon, delivery)
      assert.equal(result.outcome, 'APPLIED')
    }
    const {
      rows: [{ n }],
    } = await db.recon.query(
      'SELECT count(*)::int AS n FROM app.inbox WHERE consumer=$1',
      [consumerName],
    )
    assert.equal(n, initial + missing.length)
  }
  const controls = await verify(db)
  console.log(
    'RESULT ' +
      JSON.stringify({
        initial,
        replayed: missing.length,
        repeated: missing.length,
        controls,
      }),
  )
} finally {
  await close(db)
}
