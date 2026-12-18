# How ReconPlus verifies a payment

## Service boundaries

```mermaid
flowchart LR
  User[Browser or merchant] --> Edge[Operations API and React console]
  Edge --> P[Payments]
  Edge --> I[Webhook intake]
  Edge --> R[Reconciliation]
  Edge --> L[Ledger]
  Edge --> G[Chaos Gateway]
  P -->|Charge, refund or lookup| G
  G -->|Signed callback| I
  I -->|Verified receipt| B[(Redpanda)]
  P -->|Movements| B
  B -->|Verified receipts| P
  B -->|Movements and clearing orders| L
  L -->|Journal confirmations| B
  B -->|Movements and journals| R
  R -->|Receipts and allocations| B
  B -->|Changes and failures| W[Operations worker]
  W -->|Refresh hints| Edge
```

One local PostgreSQL instance hosts six owner databases. Payments owns attempts and refunds in `payments_db`, the gateway owns provider truth in `simulator_db` and intake owns signed receipts in `intake_db`. The ledger owns sealed journals in `ledger_db`, reconciliation owns evidence and decisions in `recon_db`, and operations owns sessions, command receipts and audit history in `ops_db`. Each runtime role has a separate migration owner. Cross-service reads use service APIs or event projections.

The [shared libraries](../architecture/shared.md) implement common contracts and messaging. SQL transactions persist facts and outbound events together. Relays can deliver twice. Consumers record processed identities and enforce business keys before confirming offsets. The browser refreshes authorized resources when it receives a hint. It can also poll.

## Checkout and recovery

```mermaid
sequenceDiagram
  participant M as Merchant
  participant P as Payments
  participant G as Gateway
  participant I as Intake
  participant B as Redpanda
  participant L as Ledger
  M->>P: Checkout with stable key
  P-->>M: 202 and payment ID
  P->>G: Charge by stable reference
  alt Signed callback arrives
    G->>I: Original bytes and signature
    I->>I: Verify, commit receipt and outbox
    I-->>G: Acknowledge
    I->>B: Publish verified receipt
    B->>P: Deliver receipt
  else Callback missing
    P->>G: Look up pending operation
    G-->>P: Provider status and identity
  end
  P->>P: Validate evidence and apply transition once
  opt Valid confirmed capture
    P->>B: Publish capture with policy snapshot
    B->>L: Deliver movement
    L->>L: Seal balanced journals and record inbox
    L->>B: Confirm postings
  end
```

Admission only creates the attempt. The callback can beat the charge response. After a lost response, look up the original reference before any resubmission. A pending operation becomes eligible after 60 seconds and the sweeper checks every 15 seconds. Expiring leases fence stale workers. Conflicting evidence enters review. A missing callback has no archived message to replay. Replay a quarantined delivery only through its owner.

The [ledger example](../../apps/ledger/README.md#from-a-capture-to-the-books) starts with ₹1,200.00 captured. Subtract ₹24.00 fee and ₹4.32 tax to obtain ₹1,171.68 receivable. Arithmetic uses integer paise. A refund reserves its share under the payment lock. Only a confirmed success posts a linked reversal. A balanced trial balance can still omit a transaction, so the completeness check compares expected movements separately.

## Three-way settlement

```mermaid
flowchart TD
  A[Payments and ledger confirmations] --> D[Freeze gateway and IST day]
  B[Provider report] --> D
  C[Independent bank statement] --> D
  C -->|Supported credit| E[Record bank receipt once in unallocated funds]
  D --> F{Detail, bank proof and journals agree?}
  F -->|No| G[Hold affected payout and open cases]
  G --> H[Review evidence and submit a new revision]
  H --> D
  F -->|Yes| I[Reserve unique allocations]
  E --> J[Wait for receipt journal]
  I --> J
  J --> K[Post allocations and wait for confirmations]
  K --> L{Zero residual and all confirmed?}
  L -->|Yes| M[Reconciled]
  L -->|No| N[Investigate or resume outstanding work]
```

A matching line may belong to a disputed payout. One bad line holds that payout while unrelated clean payouts proceed. A provider file alone cannot prove a bank credit. Revisions affecting existing postings require correction review. An identical rerun must leave the receipt and allocation counts unchanged. See [reconciliation rules](../../apps/reconciliation/README.md#run-and-investigate) and the [release walkthrough](README.md).
