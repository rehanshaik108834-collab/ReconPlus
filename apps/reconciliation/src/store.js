import { createHash, randomUUID } from 'node:crypto'
import { transaction } from '@reconplus/messaging/database.js'
import { enqueue } from '@reconplus/messaging/delivery.js'
import {
  clearing,
  clearingTopic,
  progressTopic,
} from '@reconplus/contracts/settlement.js'
import { ApiError } from '@reconplus/observability/index.js'
import { normalize } from './files.js'

/** @typedef {import('pg').PoolClient} Client */
/** @typedef {import('pg').Pool} Pool */
/** @typedef {import('./files.js').Metadata} Meta */
/** @param {string|Buffer} value */
export const hash = (value) => createHash('sha256').update(value).digest('hex')
/** @param {Client} c @param {string} scope */
export async function lock(c, scope) {
  await c.query('SELECT pg_advisory_xact_lock(hashtextextended($1,0))', [scope])
}
/** @param {Pool} db @param {string} scope @param {string|undefined} key @param {unknown} input @param {(c:Client)=>Promise<object>} work */
export function command(db, scope, key, input, work) {
  if (!key || !/^[\x21-\x7e]{1,128}$/.test(key)) throw new ApiError('MALFORMED')
  const identity = [scope, hash(key)],
    digest = hash(JSON.stringify(input))
  return transaction(db, async (c) => {
    await lock(c, scope + identity[1])
    const {
      rows: [prior],
    } = await c.query(
      'SELECT * FROM app.commands WHERE scope=$1 AND key_hash=$2',
      identity,
    )
    if (prior) {
      if (prior.digest !== digest) throw new ApiError('IDEMPOTENCY_CONFLICT')
      return prior.response
    }
    const response = await work(c)
    await c.query('INSERT INTO app.commands VALUES($1,$2,$3,$4)', [
      ...identity,
      digest,
      response,
    ])
    return response
  })
}
/** @param {Client} c @param {string} type @param {string} id @param {number} sequence @param {string} cause @param {import('@reconplus/contracts/index.js').Event['data']} data */
export async function emit(c, type, id, sequence, cause, data) {
  const eventId = randomUUID(),
    isBank = type === 'BankCreditObserved' || type === 'AllocationApproved'
  const event = {
    eventId,
    schemaVersion: /** @type {const} */ (1),
    type,
    producer: 'recon',
    aggregateType: isBank
      ? 'bank'
      : type.startsWith('Case')
        ? 'case'
        : type === 'RunProgress'
          ? 'run'
          : 'payout',
    aggregateId: id,
    sequence,
    occurredAt: new Date().toISOString(),
    correlationId: cause,
    causationId: cause,
    traceparent: null,
    data,
  }
  if (isBank) clearing.parse(event)
  await enqueue(c, {
    topic: isBank ? clearingTopic : progressTopic,
    key: id,
    event,
  })
  return eventId
}
/** @param {Client} c @param {Meta} meta @param {string} digest @param {Buffer} bytes */
export async function receive(c, meta, digest, bytes) {
  const scope = [meta.gateway, meta.businessDate, meta.source]
  await lock(c, JSON.stringify(scope))
  const {
    rows: [old],
  } = await c.query(
    `SELECT id,external_ref FROM app.imports WHERE gateway=$1 AND business_date=$2 AND source=$3 AND hash=$4`,
    [...scope, digest],
  )
  if (old) {
    if (old.external_ref !== meta.externalRef) throw new ApiError('CONFLICT')
    return { importId: old.id, hash: digest, status: 'RECEIVED' }
  }
  const {
    rows: [last],
  } = await c.query(
    `SELECT id,revision FROM app.imports WHERE gateway=$1 AND business_date=$2 AND source=$3 AND external_ref=$4 ORDER BY revision DESC LIMIT 1`,
    [...scope, meta.externalRef],
  )
  if (meta.revision !== (last?.revision ?? 0) + 1)
    throw new ApiError('CONFLICT')
  const id = randomUUID()
  await c.query(
    `INSERT INTO app.imports(gateway,business_date,source,external_ref,revision,id,hash,original,format,kind,supersedes)
 VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)`,
    [
      ...scope,
      meta.externalRef,
      meta.revision,
      id,
      digest,
      bytes,
      meta.format,
      meta.kind,
      last?.id,
    ],
  )
  return { importId: id, hash: digest, status: 'RECEIVED' }
}
/** @param {Client} c @param {string} id @param {import('@reconplus/contracts/settlement.js').Booking[]} items */
async function bank(c, id, items) {
  await lock(c, 'bank-import')
  const values = JSON.stringify(items)
  const changed = await c.query(
    `SELECT n FROM jsonb_array_elements($1::jsonb) WITH ORDINALITY t(b,n)
 JOIN app.bank_transactions x ON x.account_ref=b->>'accountRef' AND x.bank_tx_ref=b->>'bankTxRef'
 WHERE x.booking<>b LIMIT 1`,
    [values],
  )
  if (changed.rowCount) return Number(changed.rows[0].n)
  await c.query(
    `INSERT INTO app.bank_transactions(id,account_ref,bank_tx_ref,transfer_ref,booking,import_id)
 SELECT gen_random_uuid(),b->>'accountRef',b->>'bankTxRef',b->>'transferRef',b,$2
 FROM jsonb_array_elements($1::jsonb) b ON CONFLICT DO NOTHING`,
    [values, id],
  )
  await c.query(
    `INSERT INTO app.bank_rows(import_id,row_no,bank_id,raw_hash)
 SELECT $2,n,x.id,encode(sha256(convert_to(b::text,'UTF8')),'hex')
 FROM jsonb_array_elements($1::jsonb) WITH ORDINALITY t(b,n)
 JOIN app.bank_transactions x ON x.account_ref=b->>'accountRef' AND x.bank_tx_ref=b->>'bankTxRef'`,
    [values, id],
  )
  return null
}
/** Release bounded receipt batches independently of pairing or run success.
 * @param {Client} c */
export async function bookCredits(c) {
  const { rows } =
    await c.query(`SELECT * FROM app.bank_transactions WHERE receipt_event IS NULL AND account_ref='DEMO_INR'
 AND (booking->>'signedAmountPaise')::bigint>0 ORDER BY id LIMIT 100 FOR UPDATE SKIP LOCKED`)
  for (const row of rows) {
    const event = await emit(
      c,
      'BankCreditObserved',
      row.id,
      1,
      row.import_id,
      { ...row.booking, bankId: row.id, importId: row.import_id },
    )
    await c.query(
      'UPDATE app.bank_transactions SET receipt_event=$2 WHERE id=$1',
      [row.id, event],
    )
  }
  return rows.length
}
/** @param {Client} c */
export async function validateNext(c) {
  const {
    rows: [file],
  } = await c.query(`SELECT *,business_date::text AS day FROM app.imports
 WHERE status='RECEIVED' ORDER BY created_at LIMIT 1 FOR UPDATE SKIP LOCKED`)
  if (!file) return false
  const id = file.id
  await c.query("UPDATE app.imports SET status='VALIDATING' WHERE id=$1", [id])
  const result = normalize(
    {
      gateway: file.gateway,
      businessDate: file.day,
      kind: file.kind,
      source: file.source,
      externalRef: file.external_ref,
      revision: file.revision,
      format: file.format,
    },
    file.original,
  )
  let errors = result.errors
  if (result.kind === 'PROVIDER') {
    await c.query('INSERT INTO app.payouts VALUES($1,$2,$3)', [
      id,
      result.manifest,
      result.manifest.transferRef,
    ])
    await c.query(
      `INSERT INTO app.payout_lines SELECT $1,n,item FROM jsonb_array_elements($2::jsonb) WITH ORDINALITY p(item,n)`,
      [id, JSON.stringify(result.items)],
    )
  } else if (result.kind === 'BANK') {
    const row = await bank(c, id, result.items)
    if (row) errors = [{ row, code: 'BANK_IDENTITY_CONFLICT' }]
  }
  await c.query(
    'UPDATE app.imports SET status=$2,errors=$3,total=$4,row_count=$5 WHERE id=$1',
    [
      id,
      errors ? 'REJECTED' : 'READY',
      JSON.stringify(errors ?? []),
      errors ? null : result.total,
      errors ? null : result.items?.length,
    ],
  )
  return true
}
