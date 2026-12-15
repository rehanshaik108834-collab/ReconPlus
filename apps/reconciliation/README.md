# Three-way reconciliation

Start the private demo with `npm run recon:up`. Run `npm run recon:test`
separately on a machine with limited memory. The test uses a disposable
Compose project. All amounts are synthetic INR paise strings. The API listens
at `http://recon:4004/api/v1` inside Compose.

## Trust and access

Send a local Bearer token from the generated secret files. The reader token
`recon_reader` allows reads. `recon_operator` also allows case actions except
risk acceptance. `recon_finance` allows imports, runs and all case actions.
The token role identifies the actor until the operations API supplies user
identities. `recon_recovery` is separate and restricted to the private replay
routes under `/internal/v1/failures`. Ledger clearing failures use
`/internal/v1/clearing-failures` on the ledger with its recovery token.

All commands require an Idempotency-Key of 1–128 visible ASCII characters.
Replay the same intent to recover an admission response. A reused key with
different input returns 409. Do not put real payment information in this demo.

## Supply independent evidence

Use the [simulator](../chaos-gateway/README.md) to generate a provider report
and separate bank artifact. The reconciliation service never generates bank
evidence from a provider file. Submit each file separately to POST `/imports`
as multipart form data with these fields.

| Field        | Value                                                            |
| ------------ | ---------------------------------------------------------------- |
| file         | One uncompressed UTF-8 file, up to 10 MiB and 50,000 rows        |
| format       | JSON or CSV                                                      |
| gateway      | MOCK_RAZORPAY or MOCK_STRIPE                                     |
| businessDate | Movement day in Asia/Kolkata, YYYY-MM-DD                         |
| kind         | PROVIDER or BANK                                                 |
| source       | The gateway for a provider file, DEMO_BANK for a statement       |
| externalRef  | Payout reference or stable statement reference                   |
| revision     | Positive integer starting at 1, increment by one for each change |

GET `/imports/{id}` returns validation state, checksum, superseded ID, row
count, total and errors. Row zero indicates a document-level error. No
invalid file activates any rows. The original bytes and SHA-256 digest stay
in the owning database. Validation uses bounded in-memory parsing and a
transactional bulk insert. Duplicate provider references remain visible.
Overlapping statements link to the same immutable bank transaction by
account and bankTxRef. Conflicting contents for that identity reject the
whole statement. A new statement cannot silently rewrite a posted credit.

JSON provider example

```json
{
  "manifest": {
    "gateway": "MOCK_RAZORPAY",
    "businessDate": "2026-12-15",
    "payoutRef": "p1",
    "transferRef": "t1",
    "currency": "INR",
    "count": 1,
    "netPaise": "117168"
  },
  "lines": [
    {
      "kind": "CAPTURE",
      "movementRef": "pay_demo",
      "grossPaise": "120000",
      "feePaise": "2400",
      "taxPaise": "432",
      "netPaise": "117168"
    }
  ]
}
```

JSON bank example

```json
{
  "rows": [
    {
      "accountRef": "DEMO_INR",
      "bankTxRef": "b1",
      "transferRef": "t1",
      "bookedAt": "2026-12-16T06:30:00.000Z",
      "currency": "INR",
      "signedAmountPaise": "117168"
    }
  ]
}
```

CSV is an unquoted subset with exact column names and order. References
allow letters, digits, dots, underscores and hyphens. The provider layout
contains a manifest header, one manifest row, a detail header and lines.

```csv
gateway,businessDate,payoutRef,transferRef,currency,count,netPaise
MOCK_RAZORPAY,2026-12-15,p1,t1,INR,1,117168
grossPaise,feePaise,taxPaise,netPaise,movementRef,kind
120000,2400,432,117168,pay_demo,CAPTURE
```

```csv
accountRef,bankTxRef,transferRef,bookedAt,currency,signedAmountPaise
DEMO_INR,b1,t1,2026-12-16T06:30:00.000Z,INR,117168
```

## Run and investigate

POST `/reconciliation/runs` accepts gateway, businessDate, arrays
providerImportIds and bankImportIds and an optional priorRunId. A scope
covers the entire gateway day. Listed IDs must be ready and current. The
worker includes all latest ready files for the day so a caller cannot
hide a duplicate or select only favorable evidence. An empty list allows
discovery. An explicit run can check available evidence before the deadline.
A new run links to the latest completed or failed run.

Automatic scans use half-open IST days and the next calendar day at 12:00
IST plus 60 minutes of grace. Scopes with known movements or ready files
and no previous run are queued. Supply each complete day's evidence before
running. A missing source waits and produces a feed-level case after grace.
A day without any movements or imports is invisible to the scheduler.
The worker compares a count and SHA-256 digest of sorted event IDs with
Payments. Unpublished or delayed movements prevent missing-line conclusions.
The reconciler reads its own projections of payment events and journal
confirmations. A two-minute lag budget protects against premature ledger
gaps. Runs freeze input IDs and the population checkpoint. A changed snapshot
requires a new run. Completed results remain immutable.

- GET `/reconciliation/runs` and GET `/reconciliation/runs/{id}` show status,
  snapshot, counts, proof, residuals and line-level results. COMPLETED means
  the comparison finished. Check each payout status and cases separately.
- GET `/payouts/{id}` uses the provider import ID. Inspect lines, allocation
  confirmations and links to receipt and allocation journals.
- GET `/exceptions` accepts type, owner and runId filters. GET
  `/exceptions/{id}` includes version, evidence and action history.
- POST `/exceptions/{id}/actions` accepts action, reason, optional owner and
  evidenceIds. Send If-Match with the quoted current version. Actions are
  assign, investigate, resolve, reopen and acceptRisk. Assignment needs an
  owner. Resolution needs evidence. A case action cannot approve an allocation.
- Lists use cursor and limit (default 25, maximum 100). Run and case lists
  also support gateway, businessDate, status and a half-open UTC from/to range.

## Accounting boundaries

Each supported positive credit to DEMO_INR requests a single debit to BANK
and credit to UNALLOCATED, even if the provider report has not arrived.
The reconciler rejects ambiguous transfer references, unequal gross, fee,
tax or net, unknown movements and unsupported payouts. Missing values stay
null. Differences use observed minus expected. Any disputed line holds its
entire payout. Other clean payouts can proceed.

Allocation waits for the receipt journal. The reconciler reserves each
movement once and publishes clearing requests in bank order, with refunds
first. Positive allocations debit UNALLOCATED and credit gateway receivables.
Negative allocations reverse the sides. The ledger verifies the original
journals, receipt, signed net and account vector. Confirmations return through
the ledger topic. Only all confirmations and zero residual produce RECONCILED.
Changed evidence against existing reservations goes to correction review.
No automatic write-off, manual match or reversal is supported.
