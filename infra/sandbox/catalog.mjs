import { confirmation } from '@reconplus/contracts/sandbox.js'
import { z } from 'zod'
export const catalog = [
  {
    sku: 'dawn',
    name: 'First Light',
    price: 120000,
    detail:
      'Vermilion sun over the Western Ghats. A3, warm white cotton paper.',
  },
  {
    sku: 'tide',
    name: 'High Tide',
    price: 85000,
    detail:
      'A study of the Arabian Sea in cobalt and cream. A4, textured ivory stock.',
  },
  {
    sku: 'arch',
    name: 'Stepwell',
    price: 65000,
    detail:
      'A courtyard in terracotta and deep green. A5, smooth archival stock.',
  },
]
const line = z.strictObject({
  sku: z.enum(catalog.map((p) => p.sku)),
  quantity: z.int().min(1).max(3),
})
const checkout = z.union([
  z.strictObject({
    items: z.array(line).min(1).max(catalog.length),
    confirmation: confirmation.optional(),
    method: z.enum(['upi', 'card', 'decline']),
  }),
  z.strictObject({ retry: z.uuid() }),
])
export function purchase(raw) {
  const parsed = checkout.safeParse(raw)
  if (!parsed.success) return null
  const cart = parsed.data
  if (cart.retry) return cart
  const { items, method } = cart
  if (cart.confirmation && method === 'decline') return null
  if (new Set(items.map((i) => i.sku)).size !== items.length) return null
  items.sort((a, b) => a.sku.localeCompare(b.sku))
  const amount = items.reduce(
    (total, item) =>
      total + catalog.find((p) => p.sku === item.sku).price * item.quantity,
    0,
  )
  return { ...cart, amountPaise: String(amount) }
}
