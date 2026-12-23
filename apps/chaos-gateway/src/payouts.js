import { guidePattern } from '@reconplus/contracts/sandbox.js'
import { randomUUID } from 'node:crypto'
import { isDeepStrictEqual } from 'node:util'
import { z } from 'zod'
import { ApiError } from '@reconplus/observability/index.js'
import { transaction } from '@reconplus/messaging/database.js'
import {
  identifier,
  scope,
  booking,
  detail,
  manifest,
  account,
  signed,
} from '@reconplus/contracts/settlement.js'

export const payoutInput = scope.extend({
  payoutRef: identifier,
  movementRefs: z.array(identifier).min(1).max(50000).optional(),
  omit: identifier.optional(),
  feeError: identifier.optional(),
  orphan: z.boolean().default(false),
  bankFault: z
    .enum(['NONE', 'MISSING', 'SHORT', 'EXTRA', 'REVERSED'])
    .default('NONE'),
})
/** @typedef {import('pg').Pool} Pool */
/** @param {Pool} db @param {string} key @param {z.infer<typeof payoutInput>} input */
export function generate(db, key, input) {
  return transaction(db, async (c) => {
    await c.query('SELECT pg_advisory_xact_lock(hashtextextended($1,0))', [
      'payout:' + key,
    ])
    const {
      rows: [prior],
    } = await c.query(
      "SELECT input,result FROM app.chaos_commands WHERE action='payout' AND key=$1",
      [key],
    )
    if (prior) {
      if (!isDeepStrictEqual(input, prior.input))
        throw new ApiError('IDEMPOTENCY_CONFLICT')
      return prior.result
    }
    // Compute the simulator's terms from its own successful operations.
    const { rows } = await c.query(
      `SELECT provider_id,status,amount_paise FROM app.provider_operations
 WHERE gateway=$1 AND CASE WHEN $4::text IS NOT NULL AND order_ref ~ $4 THEN substring(order_ref from $4)::date=$2::date ELSE observed_at>=($2::date::timestamp AT TIME ZONE 'Asia/Kolkata')
 AND observed_at<(($2::date+1)::timestamp AT TIME ZONE 'Asia/Kolkata') END
 AND status IN ('CAPTURED','SUCCEEDED') AND ($3::text[] IS NULL OR provider_id=ANY($3))
 ORDER BY provider_id LIMIT 50001`,
      [
        input.gateway,
        input.businessDate,
        input.movementRefs,
        process.env.SANDBOX_STORE === '1' ? guidePattern : null,
      ],
    )
    if (
      !rows.length ||
      rows.length > 50000 ||
      (input.movementRefs && rows.length !== input.movementRefs.length)
    )
      throw new ApiError('INVALID')
    const original = rows.map((r) => {
      const capture = r.status === 'CAPTURED'
      const gross = BigInt(r.amount_paise) * (capture ? 1n : -1n)
      const fee = capture ? (gross * 2n + 50n) / 100n : 0n,
        tax = (fee * 18n + 50n) / 100n
      return detail.parse({
        kind: capture ? 'CAPTURE' : 'REFUND',
        movementRef: r.provider_id,
        grossPaise: String(gross),
        feePaise: String(fee),
        taxPaise: String(tax),
        netPaise: String(gross - fee - tax),
      })
    })
    const intended = original.reduce((sum, l) => sum + BigInt(l.netPaise), 0n)
    if (!signed.safeParse(String(intended)).success)
      throw new ApiError('INVALID')
    const id = randomUUID(),
      transferRef = 'tr_' + randomUUID()
    await c.query(
      'INSERT INTO app.transfer_instructions VALUES($1,$2,$3,$4,$5,$6,$7)',
      [
        id,
        input.payoutRef,
        input.gateway,
        transferRef,
        input.businessDate,
        String(intended),
        JSON.stringify(original),
      ],
    )
    const booked = intended - (input.bankFault === 'SHORT' ? 1n : 0n)
    const bankRows =
      input.bankFault === 'MISSING'
        ? []
        : [
            booking.parse({
              accountRef: account,
              bankTxRef: 'tx_' + randomUUID(),
              transferRef,
              bookedAt: new Date().toISOString(),
              currency: 'INR',
              signedAmountPaise: String(
                input.bankFault === 'REVERSED' ? -intended : booked,
              ),
            }),
          ]
    if (input.bankFault === 'EXTRA')
      bankRows.push({ ...bankRows[0], bankTxRef: 'tx_' + randomUUID() })
    await c.query('INSERT INTO app.bank_bookings VALUES($1,$2,$3)', [
      randomUUID(),
      id,
      { rows: bankRows },
    ])
    // Report faults never change the frozen transfer or bank records.
    const lines = original
      .filter((l) => l.movementRef !== input.omit)
      .map((l) =>
        l.movementRef === input.feeError
          ? {
              ...l,
              feePaise: String(BigInt(l.feePaise) + 1n),
              netPaise: String(BigInt(l.netPaise) - 1n),
            }
          : l,
      )
    if (input.orphan)
      lines.push({
        kind: 'CAPTURE',
        movementRef: 'orphan_' + randomUUID(),
        grossPaise: '1',
        feePaise: '0',
        taxPaise: '0',
        netPaise: '1',
      })
    const total = lines.reduce((sum, l) => sum + BigInt(l.netPaise), 0n)
    const header = manifest.safeParse({
      gateway: input.gateway,
      businessDate: input.businessDate,
      payoutRef: input.payoutRef,
      transferRef,
      currency: 'INR',
      count: lines.length,
      netPaise: String(total),
    })
    if (!header.success) throw new ApiError('INVALID')
    await c.query('INSERT INTO app.payout_manifests VALUES($1,$2)', [
      id,
      { manifest: header.data, lines },
    ])
    const result = {
      jobId: id,
      status: 'COMPLETED',
      providerUrl: '/api/v1/chaos/payouts/' + id + '/provider',
      bankUrl: '/api/v1/chaos/payouts/' + id + '/bank',
    }
    await c.query("INSERT INTO app.chaos_commands VALUES('payout',$1,$2,$3)", [
      key,
      input,
      result,
    ])
    return result
  })
}
/** @param {Pool} db @param {string} id @param {string} kind */
export async function artifact(db, id, kind) {
  const {
    rows: [row],
  } = await db.query(
    kind === 'provider'
      ? 'SELECT document FROM app.payout_manifests WHERE id=$1'
      : 'SELECT document FROM app.bank_bookings WHERE instruction_id=$1',
    [id],
  )
  if (!row) throw new ApiError('NOT_FOUND')
  return row.document
}
