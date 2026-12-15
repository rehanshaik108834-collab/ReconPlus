import { randomUUID } from 'node:crypto'
import { isDeepStrictEqual } from 'node:util'
import { z } from 'zod'
import { ApiError } from '@reconplus/observability/index.js'
import { ref } from '@reconplus/contracts/provider.js'
import { identifier } from '@reconplus/contracts/settlement.js'
import { emit, hash } from './store.js'

/** @typedef {import('pg').PoolClient} Client */
/** @typedef {import('pg').QueryResultRow} Row */
export const action = z.strictObject({
  action: z.enum(['assign', 'investigate', 'resolve', 'reopen', 'acceptRisk']),
  owner: identifier.optional(),
  reason: z.string().trim().min(1).max(512),
  evidenceIds: z.array(ref).max(100).default([]),
})
/** @param {Client} c @param {Row} row @param {string} actor @param {string} name @param {string} reason @param {object} evidence */
async function audit(c, row, actor, name, reason, evidence) {
  await c.query(
    'INSERT INTO app.case_events(case_id,version,run_id,actor,action,reason,evidence) VALUES($1,$2,$3,$4,$5,$6,$7)',
    [row.id, row.version, row.run_id, actor, name, reason, evidence],
  )
  await emit(
    c,
    row.version === 1 ? 'CaseOpened' : 'CaseUpdated',
    row.id,
    row.version,
    row.run_id,
    { caseId: row.id, runId: row.run_id, status: row.state, type: row.type },
  )
}
/** @param {Client} c @param {Row} run @param {import('./match.js').Issue[]} issues @param {boolean} [complete] */
export async function synchronize(c, run, issues, complete = true) {
  const { rows } = await c.query(
    'SELECT * FROM app.cases WHERE gateway=$1 AND business_date=$2 FOR UPDATE',
    [run.gateway, run.day],
  )
  const prior = new Map(rows.map((r) => [r.issue_key, r]))
  for (const issue of issues) {
    const key = hash(
      JSON.stringify([run.gateway, run.day, issue.type, issue.key]),
    )
    const old = prior.get(key)
    prior.delete(key)
    const evidence = JSON.parse(JSON.stringify(issue))
    if (
      old &&
      old.state !== 'RESOLVED' &&
      isDeepStrictEqual(old.evidence, evidence)
    ) {
      await c.query('UPDATE app.cases SET run_id=$2 WHERE id=$1', [
        old.id,
        run.id,
      ])
      continue
    }
    const {
      rows: [row],
    } = await c.query(
      `INSERT INTO app.cases(id,issue_key,gateway,business_date,type,run_id,evidence)
 VALUES($1,$2,$3,$4,$5,$6,$7) ON CONFLICT(issue_key) DO UPDATE SET state='OPEN',version=cases.version+1,
 run_id=excluded.run_id,evidence=excluded.evidence RETURNING *`,
      [randomUUID(), key, run.gateway, run.day, issue.type, run.id, evidence],
    )
    await audit(
      c,
      row,
      'matcher',
      old ? 'reopen' : 'open',
      issue.type,
      evidence,
    )
  }
  if (!complete) return
  for (const old of prior.values()) {
    if (old.state === 'RESOLVED') continue
    const {
      rows: [row],
    } = await c.query(
      "UPDATE app.cases SET state='RESOLVED',version=version+1,run_id=$2 WHERE id=$1 RETURNING *",
      [old.id, run.id],
    )
    await audit(
      c,
      row,
      'matcher',
      'resolve',
      'Evidence no longer conflicts in the superseding run',
      { previousRunId: old.run_id },
    )
  }
}
/** @param {Client} c @param {string} id @param {string} role @param {string|undefined} tag @param {z.infer<typeof action>} input */
export async function act(c, id, role, tag, input) {
  const {
    rows: [row],
  } = await c.query('SELECT * FROM app.cases WHERE id=$1 FOR UPDATE', [id])
  if (!row) throw new ApiError('NOT_FOUND')
  if (tag !== '"' + row.version + '"') throw new ApiError('STALE')
  if (input.action === 'acceptRisk' && role !== 'finance')
    throw new ApiError('FORBIDDEN')
  if (input.action === 'assign' && !input.owner) throw new ApiError('INVALID')
  if (
    ['ACCEPTED_RISK', 'RESOLVED'].includes(row.state) !==
    (input.action === 'reopen')
  )
    throw new ApiError('CONFLICT')
  if (input.evidenceIds.length) {
    const evidence = await c.query(
      "SELECT id FROM app.imports WHERE id=ANY($1) AND gateway=$2 AND business_date=$3 AND status='READY'",
      [input.evidenceIds, row.gateway, row.business_date],
    )
    if (evidence.rowCount !== input.evidenceIds.length)
      throw new ApiError('INVALID')
  }
  if (input.action === 'resolve' && !input.evidenceIds.length)
    throw new ApiError('INVALID')
  const state = {
    assign: row.state,
    investigate: 'INVESTIGATING',
    resolve: 'RESOLVED',
    reopen: 'OPEN',
    acceptRisk: 'ACCEPTED_RISK',
  }[input.action]
  const {
    rows: [next],
  } = await c.query(
    'UPDATE app.cases SET version=version+1,state=$2,owner=$3 WHERE id=$1 RETURNING *',
    [id, state, input.action === 'assign' ? input.owner : row.owner],
  )
  await audit(c, next, role, input.action, input.reason, {
    ids: input.evidenceIds,
    owner: next.owner,
    from: row.state,
    to: state,
  })
  return { caseId: id, status: state, version: next.version }
}
