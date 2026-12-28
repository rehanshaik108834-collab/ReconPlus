# Follow one payment through ReconPlus

Start at the decision a finance reviewer must make. Does the bank credit match both the provider's report and the internal ledger? The guided case deliberately makes the first answer **no**.

```mermaid
flowchart LR
  Browser --> Edge[HTTPS edge]
  Edge --> Story[Static story]
  Edge --> Guest[Visitor gateway]
  Guest --> Ops[Operations API]
  Ops --> Pay[Payments]
  Pay --> Mock[Chaos Gateway]
  Mock --> Intake[Webhook intake]
  Intake --> Bus[Redpanda]
  Bus --> Pay
  Pay --> Bus
  Bus --> Ledger[Ledger]
  Ledger --> Bus
  Bus --> Recon[Reconciliation]
  Ops --> Recon
  Bus --> Ops
```

Arrows show selected interactions. Each owner persists its own records in PostgreSQL. The demo shares a database server and broker. A broker transports events so downstream work can finish after the original HTTP response.

1. **Admit a visitor.** [The edge](../infra/sandbox/edge.mjs) serves the story independently and proxies application requests over a local socket in hosted mode. [The guest gateway](../infra/sandbox/guest.mjs) checks the session, role and allowed operations. [The slot](../infra/sandbox/slot.mjs) controls provisioning and retirement. A browser never gets Docker credentials.
2. **Start checkout.** [The guided UI](../apps/console/src/journey.tsx) and [journey coordinator](../infra/sandbox/journey.mjs) select a synthetic order. [Dispatch](../apps/payments/src/dispatch.js) preserves a stable reference across attempts. An ambiguous response can mean that the provider already captured the money.
3. **Handle missing evidence.** Normally [webhook intake](../apps/webhook-intake/src/receipts.js) records a verified provider notification. Here the mock deliberately omits it. The [sweeper](../apps/payments/src/sweeper.js) looks up payment status. The [recovery rules](../apps/payments/RECOVERY.md) limit retries. A missing callback alone cannot justify another charge.
4. **Post once per business effect.** [Delivery helpers](../packages/messaging/delivery.js) use an outbox to store pending publication alongside the database change and an inbox to recognize redelivery. [Ledger posting](../apps/ledger/src/post.js) creates balanced debit and credit lines. The system tolerates repeated delivery without claiming that the network delivers exactly once.
5. **Decide whether to clear.** [Matching](../apps/reconciliation/src/match.js) compares the evidence. [Cases](../apps/reconciliation/src/cases.js) preserve discrepancies. [Clearing](../apps/ledger/src/clearing.js) handles allocations. Correcting the missing refund brings the expected amount down by one paisa. The five order journals cover capture, charges, refund and two allocations. The bank receipt is separate.
6. **Verify and retire.** The [trace](../apps/console/src/trace.tsx) and [reconciliation screens](../apps/console/src/recon.tsx) expose evidence to the visitor. A rerun must preserve journal identities. Reset replaces the environment and verifies its seed before handing it to a visitor. Cleanup failure blocks admission.

### Where this design runs out of capacity

One active visitor owns the whole demo. Supporting many simultaneous visitors would require separately isolated slots, a capacity-aware scheduler and a budget for each slot. Sharing tables without checking every read, background worker and event stream would weaken the isolation demonstrated here.
