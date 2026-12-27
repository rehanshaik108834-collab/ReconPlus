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
    label: 'Payment reconciliation · Demo',
    title: 'Follow the',
    accent: 'last paisa.',
    copy: 'A customer pays ₹1,200. The bank deposit comes up one paisa short. Follow the receipt to see where the numbers part ways.',
    action: 'Follow the payment',
  },
  {
    name: 'Checkout',
    label: '12:42:03 IST / Checkout',
    title: 'One tap.',
    accent: '₹1,200 paid.',
    copy: 'The provider captures the payment for order #10482. The shop is still waiting for confirmation before it can mark the order paid.',
    action: 'Check confirmation',
  },
  {
    name: 'Missing',
    label: '12:42:33 IST / Timeout',
    title: 'The message',
    accent: 'goes missing.',
    copy: 'The confirmation never arrives. Charging again could bill the customer twice. ReconPlus checks the original payment with the provider.',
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
    copy: `The bank credits ${sample.bank}. ReconPlus holds the payout for review. The missing confirmation and the shortfall are separate problems.`,
    action: 'See the case',
  },
  {
    name: 'Review',
    label: 'Order #10482 / Review',
    title: 'Your turn to',
    accent: 'investigate.',
    copy: 'Open the case to compare the ledger and bank deposit. The simulated timeline shows how a provider lookup avoids a second charge.',
    action: 'Start again',
  },
]
