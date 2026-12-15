import { account } from '@reconplus/contracts/settlement.js'

/** @typedef {import('@reconplus/contracts/settlement.js').Detail} Detail */
/** @typedef {import('@reconplus/contracts/settlement.js').Manifest} Manifest */
/** @typedef {import('@reconplus/contracts/settlement.js').Booking} Booking */
/** @typedef {import('@reconplus/contracts/settlement.js').JournalFact['data']} Journal */
/** @typedef {{id:string,event_id:string,payment_id:string,kind:'CAPTURE'|'REFUND',gateway:string,provider_ref:string,occurred_at:Date,
 fact:{amountPaise:string,expectedFeePaise?:string,expectedTaxPaise?:string,orderId:string,chargeProviderId?:string},journal:Journal|null,charges:Journal|null,original_id?:string}} Movement */
/** @typedef {{id:string,booking:Booking,receipt_event:string|null,journal:Journal|null,active?:boolean}} Bank */
/** @typedef {{id:string,manifest:Manifest,lines:Detail[]}} Payout */
/** @typedef {{type:string,key:string,payoutId:string|null,expected:unknown,observed:unknown,difference?:string|null,rowNo?:number}} Issue */
/** @typedef {{movement:Movement,rowNo:number,line:Detail}} Match */
/** @param {string} day */
export const dueAt = (day) => Date.parse(day + 'T00:00:00+05:30') + 37 * 3600000
/** @param {Movement} movement @returns {Detail} */
export function expected(movement) {
  const { fact, kind, provider_ref } = movement
  const grossPaise = (kind === 'REFUND' ? '-' : '') + fact.amountPaise,
    feePaise = fact.expectedFeePaise ?? '0',
    taxPaise = fact.expectedTaxPaise ?? '0'
  return {
    movementRef: provider_ref,
    kind,
    grossPaise,
    feePaise,
    taxPaise,
    netPaise: String(BigInt(grossPaise) - BigInt(feePaise) - BigInt(taxPaise)),
  }
}
/** Compare the full account vector, including direction, to the independent source.
 * @param {Journal|null} journal @param {Record<string,bigint>} vector */
export function agrees(journal, vector) {
  if (!journal || journal.lines.length !== Object.keys(vector).length)
    return false
  const remaining = new Map(Object.entries(vector))
  let debit = 0n,
    credit = 0n
  for (const line of journal.lines) {
    const value = BigInt(line.amountPaise)
    if (
      remaining.get(line.accountId) !== (line.side === 'DEBIT' ? value : -value)
    )
      return false
    remaining.delete(line.accountId)
    if (line.side === 'DEBIT') debit += value
    else credit += value
  }
  return (
    !remaining.size &&
    debit === credit &&
    String(debit) === journal.debitPaise &&
    String(credit) === journal.creditPaise
  )
}
/** @param {Movement} m */
export function journalProblem(m) {
  const d = expected(m),
    receivable = 'RECEIVABLE:' + m.gateway
  const gross = BigInt(d.grossPaise),
    fee = BigInt(d.feePaise),
    tax = BigInt(d.taxPaise)
  const { journal, charges } = m
  if (!journal || (fee + tax > 0n && !charges)) return 'LEDGER_GAP'
  for (const j of [journal, charges]) {
    if (
      j &&
      (j.sourceId !== m.event_id ||
        j.paymentId !== m.payment_id ||
        j.providerId !== m.provider_ref ||
        j.gateway !== m.gateway ||
        j.orderId !== m.fact.orderId ||
        Date.parse(j.effectiveAt) !== m.occurred_at.getTime())
    )
      return 'LEDGER_MISMATCH'
  }
  if (
    journal.kind !== m.kind ||
    !agrees(journal, {
      [receivable]: gross,
      [m.kind === 'CAPTURE' ? 'SALES' : 'SALES_RETURNS']: -gross,
    })
  )
    return 'LEDGER_MISMATCH'
  if (
    m.kind === 'REFUND' &&
    (!m.original_id ||
      journal.reversalOf !== m.original_id ||
      journal.chargeProviderId !== m.fact.chargeProviderId ||
      journal.refundId !== m.id)
  )
    return 'LEDGER_MISMATCH'
  if (
    charges &&
    (charges.kind !== 'CHARGES' ||
      !agrees(charges, {
        [receivable]: -fee - tax,
        ...(fee ? { PROCESSING_FEE: fee } : {}),
        ...(tax ? { FEE_TAX: tax } : {}),
      }))
  )
    return 'LEDGER_MISMATCH'
  return null
}
/** @template T @param {T[]} rows @param {(row:T)=>string} key */
function group(rows, key) {
  /** @type {Map<string,T[]>} */
  const map = new Map()
  for (const row of rows) {
    const k = key(row),
      items = map.get(k) ?? []
    items.push(row)
    map.set(k, items)
  }
  return map
}
/** @param {Detail} line */
const reference = (line) => line.kind + ':' + line.movementRef
/** @param {Movement[]} movements @param {Payout[]} payouts @param {Bank[]} banks */
export function match(movements, payouts, banks) {
  const population = new Map(movements.map((m) => [reference(expected(m)), m]))
  const details = group(
    payouts.flatMap((p) => p.lines),
    reference,
  )
  const transfers = group(banks, (b) => b.booking.transferRef)
  const reports = group(payouts, (p) => p.manifest.transferRef)
  /** @type {Issue[]} */
  const independent = []
  for (const m of movements) {
    const wanted = expected(m)
    if (!details.has(reference(wanted))) {
      independent.push({
        type: 'MISSING_LINE',
        key: m.id,
        payoutId: null,
        expected: wanted,
        observed: null,
        difference: null,
      })
      const problem = journalProblem(m)
      if (problem)
        independent.push({
          type: problem,
          key: m.id,
          payoutId: null,
          expected: wanted,
          observed: m.journal,
        })
    }
  }
  for (const b of banks)
    if (!reports.has(b.booking.transferRef))
      independent.push({
        type:
          BigInt(b.booking.signedAmountPaise) < 0n
            ? 'BANK_REVERSED'
            : 'BANK_EXTRA',
        key: b.id,
        payoutId: null,
        expected: null,
        observed: b.booking,
        difference: null,
      })
  const groups = payouts.map((p) => {
    const header = p.manifest
    /** @type {Issue[]} */
    const issues = []
    /** @type {Match[]} */
    const clean = []
    /** @param {string} type @param {string} key @param {unknown} wanted @param {unknown} actual @param {number} [rowNo] @param {string|null} [difference] */
    function issue(type, key, wanted, actual, rowNo, difference = null) {
      issues.push({
        type,
        key: header.payoutRef + ':' + key,
        payoutId: p.id,
        expected: wanted,
        observed: actual,
        rowNo,
        difference,
      })
    }
    for (const [i, line] of p.lines.entries()) {
      const key = reference(line),
        row = i + 1,
        m = population.get(key)
      const wanted = m ? expected(m) : null
      if ((details.get(key)?.length ?? 0) > 1) {
        issue('DUPLICATE_LINE', key + ':' + row, wanted, line, row)
        continue
      }
      if (!m || !wanted) {
        issue(
          ['CAPTURE', 'REFUND'].includes(line.kind)
            ? 'ORPHAN'
            : 'UNSUPPORTED_LINE',
          key,
          null,
          line,
          row,
        )
        continue
      }
      const before = issues.length
      const problem = journalProblem(m)
      if (problem)
        issue(
          problem,
          key,
          wanted,
          { journal: m.journal, charges: m.charges },
          row,
        )
      for (const field of /** @type {const} */ ([
        'grossPaise',
        'feePaise',
        'taxPaise',
        'netPaise',
      ])) {
        if (line[field] !== wanted[field])
          issue(
            field.slice(0, -5).toUpperCase() + '_DIFFERENCE',
            key,
            wanted,
            line,
            row,
            String(BigInt(line[field]) - BigInt(wanted[field])),
          )
      }
      if (
        BigInt(line.netPaise) !==
        BigInt(line.grossPaise) - BigInt(line.feePaise) - BigInt(line.taxPaise)
      )
        issue('LINE_ARITHMETIC', key, wanted, line, row)
      if (line.netPaise === '0')
        issue('UNSUPPORTED_LINE', key, wanted, line, row)
      if (before === issues.length)
        clean.push({ movement: m, rowNo: row, line })
    }
    if (BigInt(header.netPaise) <= 0n)
      issue('NONPOSITIVE_PAYOUT', 'total', null, header.netPaise)
    const candidates = transfers.get(header.transferRef) ?? []
    const bank = candidates.length === 1 ? candidates[0] : null
    if (!candidates.length) issue('BANK_MISSING', 'bank', header, null)
    if (candidates.length > 1 || reports.get(header.transferRef)?.length !== 1)
      issue(
        'BANK_AMBIGUOUS',
        'bank',
        header,
        candidates.map((c) => c.booking),
      )
    if (bank) {
      const b = bank.booking
      if (bank.active === false) issue('BANK_OUTSIDE_INPUT', 'bank', header, b)
      else if (b.accountRef !== account)
        issue('BANK_ACCOUNT', 'bank', account, b.accountRef)
      else if (BigInt(b.signedAmountPaise) <= 0n)
        issue('BANK_REVERSED', 'bank', header, b)
      else if (b.signedAmountPaise !== header.netPaise)
        issue(
          'BANK_AMOUNT',
          'bank',
          header,
          b,
          undefined,
          String(BigInt(b.signedAmountPaise) - BigInt(header.netPaise)),
        )
      if (
        bank.journal &&
        (bank.journal.sourceId !== bank.receipt_event ||
          bank.journal.kind !== 'RECEIPT' ||
          bank.journal.bankId !== bank.id ||
          bank.journal.bankTxRef !== b.bankTxRef ||
          bank.journal.transferRef !== b.transferRef ||
          bank.journal.effectiveAt !== b.bookedAt ||
          bank.journal.accountRef !== b.accountRef ||
          !agrees(bank.journal, {
            BANK: BigInt(b.signedAmountPaise),
            UNALLOCATED: -BigInt(b.signedAmountPaise),
          }))
      )
        issue('LEDGER_MISMATCH', 'receipt', b, bank.journal)
    }
    return { payout: p, issues, clean, bank }
  })
  return { groups, independent }
}
