export const money = (raw?: string | null) => {
  if (raw == null) return '—'
  const value = BigInt(raw),
    v = value < 0n ? -value : value
  return (
    (value < 0n ? '−' : '') +
    '₹' +
    (v / 100n).toLocaleString('en-IN') +
    '.' +
    String(v % 100n).padStart(2, '0')
  )
}
export function paise(text: string) {
  if (!/^\d{1,17}(\.\d{1,2})?$/.test(text)) return 0n
  const [r, p = ''] = text.split('.')
  return BigInt(r) * 100n + BigInt(p.padEnd(2, '0'))
}
export function day(time = Date.now()) {
  return new Date(time + 19800000).toISOString().slice(0, 10)
}
export function start(date: string, offset = 0) {
  const t = Date.parse(date + 'T00:00:00+05:30')
  return Number.isFinite(t)
    ? new Date(t + offset * 86400000).toISOString()
    : undefined
}
export function when(value?: string | null) {
  if (!value) return '—'
  return new Date(value).toLocaleString('en-IN', {
    timeZone: 'Asia/Kolkata',
    day: '2-digit',
    month: 'short',
    year: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
  })
}
export function title(text: string) {
  return text
    .replace(/([a-z])([A-Z])/g, '$1 $2')
    .replaceAll('_', ' ')
    .toLowerCase()
    .replace(/^./, (x) => x.toUpperCase())
}
export const short = (s: string) =>
  s.length > 20 ? s.slice(0, 8) + '…' + s.slice(-5) : s
export const gateway = (s: string) =>
  s === 'MOCK_RAZORPAY' ? 'Razorpay' : s === 'MOCK_STRIPE' ? 'Stripe' : s
export const ids = (s: FormDataEntryValue | null) =>
  String(s ?? '')
    .split(/[\s,]+/)
    .filter(Boolean)
export function resource(id?: string) {
  return /^[\da-f]{8}-[\da-f]{4}-[\da-f]{4}-[\da-f]{4}-[\da-f]{12}$/i.test(
    id ?? '',
  )
    ? id!
    : 'invalid'
}
