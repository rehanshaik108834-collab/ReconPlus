import { z } from 'zod'
import {
  scope,
  booking,
  manifest,
  detail,
  identifier,
} from '@reconplus/contracts/settlement.js'
import { ApiError } from '@reconplus/observability/index.js'

export const metadata = scope.extend({
  kind: z.enum(['PROVIDER', 'BANK']),
  source: identifier,
  externalRef: identifier,
  revision: z.int().min(1),
  format: z.enum(['JSON', 'CSV']),
})
/** @typedef {z.infer<typeof metadata>} Metadata */
export const limit = 10 * 1024 * 1024
/** @param {Buffer} bytes @param {string} contentType */
export async function upload(bytes, contentType) {
  if (
    !Buffer.isBuffer(bytes) ||
    !contentType.startsWith('multipart/form-data;')
  )
    throw new ApiError('MALFORMED')
  const form = await new Response(new Uint8Array(bytes), {
    headers: { 'content-type': contentType },
  })
    .formData()
    .catch(() => null)
  if (!form) throw new ApiError('MALFORMED')
  const { file, ...fields } = Object.fromEntries(form)
  if (
    !(file instanceof File) ||
    new Set(form.keys()).size !== Array.from(form.keys()).length
  )
    throw new ApiError('INVALID')
  if (file.size > limit) throw new ApiError('TOO_LARGE')
  if (
    typeof fields.revision !== 'string' ||
    !/^[1-9]\d{0,8}$/.test(fields.revision)
  )
    throw new ApiError('INVALID')
  const meta = metadata.safeParse({
    ...fields,
    revision: Number(fields.revision),
  })
  if (
    !meta.success ||
    (meta.data.kind === 'PROVIDER'
      ? meta.data.source !== meta.data.gateway
      : meta.data.source !== 'DEMO_BANK')
  )
    throw new ApiError('INVALID')
  return { meta: meta.data, bytes: Buffer.from(await file.arrayBuffer()) }
}

class FileError extends Error {
  /** @param {string} message @param {number} row */
  constructor(message, row) {
    super(message)
    this.row = row
  }
}
/** Unquoted UTF-8 fields only. No allowed field can contain a comma or quote.
 * @param {string} text @param {boolean} provider */
function csv(text, provider) {
  const records = text.replace(/\r?\n$/, '').split(/\r?\n/)
  if (
    records.length > 50003 ||
    text.includes('"') ||
    (text.includes('\r') && /\r(?!\n)/.test(text))
  )
    throw new FileError('INVALID_CSV', 0)
  /** @param {string[]} names @param {number} row */
  function read(names, row) {
    const values = records[row]?.split(',')
    if (values?.length !== names.length)
      throw new FileError('COLUMN_COUNT', row + 1)
    return Object.fromEntries(names.map((name, i) => [name, values[i]]))
  }
  const names = Object.keys(provider ? detail.shape : booking.shape)
  const start = provider ? 2 : 0
  if (records[start] !== names.join(','))
    throw new FileError('WRONG_HEADER', start + 1)
  const items = records
    .slice(start + 1)
    .map((_, i) => read(names, start + i + 1))
  if (!provider) return { rows: items }
  const keys = Object.keys(manifest.shape)
  if (records[0] !== keys.join(',')) throw new FileError('WRONG_HEADER', 1)
  const header = read(keys, 1)
  if (!/^(0|[1-9]\d{0,4})$/.test(header.count))
    throw new FileError('INVALID_COUNT', 2)
  return { manifest: { ...header, count: Number(header.count) }, lines: items }
}

const rows = z.array(z.unknown()).max(50000)
const report = z.strictObject({ manifest, lines: rows })
const statement = z.strictObject({ rows })
/** @template T @param {z.ZodType<T>} schema @param {unknown[]} items */
function validateRows(schema, items) {
  return items.map((value, i) => {
    const parsed = schema.safeParse(value)
    if (!parsed.success)
      throw new FileError(
        'INVALID_' +
          String(parsed.error.issues[0].path[0] ?? 'ROW').toUpperCase(),
        i + 1,
      )
    return parsed.data
  })
}
/** @param {Metadata} meta @param {Buffer} bytes */
export function normalize(meta, bytes) {
  try {
    if (bytes.length > limit) throw new FileError('SIZE_LIMIT', 0)
    const text = new TextDecoder('utf8', { fatal: true }).decode(bytes)
    const provider = meta.kind === 'PROVIDER'
    const value = meta.format === 'CSV' ? csv(text, provider) : JSON.parse(text)
    if (!provider) {
      const items = validateRows(booking, statement.parse(value).rows)
      const seen = new Set()
      for (const [i, item] of items.entries()) {
        const key = JSON.stringify([item.accountRef, item.bankTxRef])
        if (seen.has(key)) throw new FileError('DUPLICATE_BANK_ID', i + 1)
        seen.add(key)
      }
      return {
        kind: /** @type {const} */ ('BANK'),
        items,
        total: String(
          items.reduce((n, r) => n + BigInt(r.signedAmountPaise), 0n),
        ),
      }
    }
    const { manifest: m, lines } = report.parse(value)
    if (
      m.gateway !== meta.gateway ||
      m.businessDate !== meta.businessDate ||
      m.payoutRef !== meta.externalRef ||
      m.count !== lines.length
    )
      throw new FileError('MANIFEST_SCOPE_OR_COUNT', 0)
    const items = validateRows(detail, lines)
    const total = String(items.reduce((n, r) => n + BigInt(r.netPaise), 0n))
    if (total !== m.netPaise) throw new FileError('MANIFEST_TOTAL', 0)
    return {
      kind: /** @type {const} */ ('PROVIDER'),
      items,
      total,
      manifest: m,
    }
  } catch (error) {
    return {
      kind: /** @type {const} */ ('REJECTED'),
      errors: [
        error instanceof FileError
          ? { row: error.row, code: error.message }
          : { row: 0, code: 'INVALID_DOCUMENT' },
      ],
    }
  }
}
