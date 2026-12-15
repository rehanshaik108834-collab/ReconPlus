# ReconPlus ledger

Run `npm run ledger:up` with Docker Desktop running. It starts the payment
flow, ledger API and independent ledger worker. All routes are private to the
Compose network. The local demonstration uses synthetic INR payments only.

## From a capture to the books

The ledger.payments.v1 consumer reads reconplus.payments.v1 from its committed
offset or the earliest retained event. It verifies the payment identity, status,
version, routing key, currency and charges. The payment event supplies a policy
snapshot. Older upi-demo-v1 and card-demo-v1 events use their original seeded
rates. Calculation uses positive integer paise with half-up rounding per charge.

A ₹1,200 capture under the seeded policy produces these two journals.

| Journal | Account            | Debit (paise) | Credit (paise) |
| ------- | ------------------ | ------------: | -------------: |
| CAPTURE | Gateway receivable |        120000 |                |
| CAPTURE | Sales              |               |         120000 |
| CHARGES | Processing fee     |          2400 |                |
| CHARGES | Fee tax            |           432 |                |
| CHARGES | Gateway receivable |               |           2832 |

The merchant has ₹1,171.68 outstanding from the gateway. Bank receipt requires
independent bank evidence in the reconciliation phase. Zero-value components
are omitted. When both charges round to zero there is only a capture journal.

The inbox, sealed journals, postings and JournalPosted outbox records commit
together. Each confirmation goes to reconplus.ledger.v1 keyed by journal kind
and movement ID. The ledger preserves the source event, effective time, recording
time and original policy. A repeated event ID must have identical content.
A new event ID for the same movement and fingerprint has no additional effect.
Changed content or a reused provider operation is quarantined for review.

PostgreSQL enforces positive amounts, matching currency, one posting per account,
at least one debit and credit, equal totals and the expected accounts and amounts
for the source. Deferred checks require complete sealed journals by commit.
The runtime writer cannot edit or delete history, reopen a journal or add lines
after sealing. There is no generic write or balance override endpoint.

## Refunds

Only RefundSucceeded posts a journal. Its business key is `REFUND:{refundId}`
and reversalOf points to the original sealed CAPTURE journal. The database
checks the order, merchant, provider charge, payment, currency, amount and
posting directions. Cumulative refunds cannot exceed the original sale.

A later ₹100 refund debits SALES_RETURNS by 10000 paise and credits the
gateway receivable by 10000. The ₹24 fee and ₹4.32 tax remain, leaving
₹1,071.68 before any payouts. If the original ₹1,171.68 has already been
paid, the refund represents a ₹100 deduction from a subsequent payout.
The [reconciliation suite](../reconciliation/README.md) verifies this deduction
against a later mixed payout, including its bank receipt and signed allocations.
Ledger controls compare the original commerce movements separately from
clearing. The trial balance includes both. A RECEIPT debits BANK and credits
UNALLOCATED. An ALLOCATION clears a signed receivable against that receipt.

Controls compare successful refund IDs, provider IDs and amounts at the same
cutoff. Both expected and posted include refundCount and refundPaise. Net is
gross less fees, tax and refunds. Pending and failed refunds have no effect.

## Private read API

Use the generated ledger_reader Bearer credential on
`http://ledger:4003/api/v1/ledger`. Keep credential files private. The ledger
worker only receives its own database credential. Replay uses a separate
ledger_recovery token and targets ledger.payments.v1 through the
[recovery protocol](../payments/RECOVERY.md) at the ledger host.

| GET path       | Optional filters                        | Returns                                                                                                            |
| -------------- | --------------------------------------- | ------------------------------------------------------------------------------------------------------------------ |
| /accounts      | asOf                                    | Account metadata, cumulative debits, credits and signed balances                                                   |
| /trial-balance | asOf                                    | Account rows, turnover totals, closing debit and credit totals, drift and balanced flag                            |
| /journals      | asOf, account, paymentId, limit, cursor | Sealed headers and all their lines, sorted by descending effective time and ID                                     |
| /controls      | asOf, paymentId                         | Independent capture and book counts, gross, fee, tax, net, differences, unresolved delivery count and completeness |

Amounts are decimal strings in paise. Account balances use debits minus credits.
Pass an inclusive UTC ISO timestamp for asOf. The default is now. A late entry
can appear in an earlier effective period. Keep the returned asOf and filters
when passing nextCursor. The default page size is 25 and the maximum is 100.
Use the account ID, for example RECEIVABLE:MOCK_STRIPE.

Controls compare the payment service's capture history with actual postings by
payment ID through two independently paged reads. The ledger never opens the
payments database. Differences include missing or unexpected movements,
wrong provider references and component mismatches. Up to 100 examples accompany
the full count. Unresolved delivery counts reflect current review status.
In-flight delivery can temporarily show a gap. Repeat at a fixed cutoff after
workers drain. A failed source request returns 503. Trial balance remains
available independently. A zero drift alone cannot establish completeness.

## Verification

- `npm run ledger:test` tests SQL constraints and rollback, then pauses consumption
  to demonstrate a missing capture, catches up, checks reports, restarts the worker
  and tests replay and conflicting evidence. It also stops the test payment service.
- `npm run ledger:scenario` extends the recovery scenario with 100 sales, 20 dropped
  callbacks and 90 redundant deliveries. It checks each journal against the batch
  and compares source totals with the ledger across multiple report pages.
- `npm run refunds:test` checks linked refund journals, independent controls,
  excessive returns, recovery and replay against both simulated gateways.

These tests use disposable, uniquely named Compose projects. Run them one at a
time on a machine with limited memory.
