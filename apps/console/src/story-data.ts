import { money } from './format'

const captured = 120000n
const fee = 2400n
const tax = 432n
const expected = captured - fee - tax
const bank = 117167n
const amount = (value: bigint) => money(String(value))
export const sample = {
  paid: amount(captured),
  fee: amount(-fee),
  tax: amount(-tax),
  expected: amount(expected),
  bank: amount(bank),
  difference: amount(bank - expected),
}
export const chapters = [
  {
    name: 'Start',
    label: 'Automated payment reconciliation',
    title: 'Follow the',
    accent: 'last paisa.',
    copy: 'ReconPlus matches payments against bank deposits and flags discrepancies down to a single paisa. See how it works on a simulated ₹1,200 payment.',
    action: 'Trace payment',
  },
  {
    name: 'Checkout',
    label: '12:42:03 IST / Checkout',
    title: 'One tap.',
    accent: '₹1,200 paid.',
    copy: 'The provider captures ₹1,200 for order #10482. The merchant is still waiting for confirmation.',
    action: 'Check confirmation',
  },
  {
    name: 'Missing',
    label: '12:42:33 IST / Timeout',
    title: 'The message',
    accent: 'goes missing.',
    copy: 'The confirmation never arrives. ReconPlus checks the original charge with the provider so the customer won’t pay twice.',
    action: 'Check with provider',
  },
  {
    name: 'Recovery',
    label: '12:43:03 IST / Verified',
    title: 'Confirmed.',
    accent: 'Only once.',
    copy: `The provider confirms the original charge. ReconPlus records it once. After ₹24 in fees and ₹4.32 in tax, the shop expects ${sample.expected}.`,
    action: 'Compare deposits',
  },
  {
    name: 'Bank',
    label: '13:30:00 IST / Settlement',
    title: 'One paisa',
    accent: 'out of place.',
    copy: `The ledger shows ${sample.expected}. The bank credits ${sample.bank}. ReconPlus flags the difference and holds the payout for review.`,
    action: 'See the case',
  },
  {
    name: 'Review',
    label: 'Order #10482 / Review',
    title: 'Payout on',
    accent: 'hold.',
    copy: 'Review the charge, fees and bank deposit together. The recovery timeline shows when ReconPlus verified the original payment.',
    action: 'Back to top',
  },
]
