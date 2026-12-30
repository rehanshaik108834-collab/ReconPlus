# ReconPlus

**Payment recovery and three-way reconciliation** · Node.js · TypeScript · React · PostgreSQL · Redpanda · Docker

[Explore the interactive landing page](https://rehanshaik108834-collab.github.io/ReconPlus/) · [Watch the 59-second demo](https://rehanshaik108834-collab.github.io/ReconPlus/demo.html) · [Run the sandbox locally](portfolio/recovery.md)

**A customer paid ₹1,200. The confirmation never arrived. Would you charge them again?**

ReconPlus checks the original payment with a simulated provider. Later, the provider reports a payout of ₹1,171.68, but the bank received ₹1,171.67. Trace the missing refund, correct the report and rerun the match to verify that the ledger stays unchanged.

The public site includes the interactive payment flow and a captioned recording. The full sandbox runs locally with Docker. All transactions are simulated.

[![Follow the last paisa from checkout to the bank statement](docs/console/flow-1440.png)](https://rehanshaik108834-collab.github.io/ReconPlus/)

[Architecture walkthrough](portfolio/architecture.md) · [Benchmark results and limitations](portfolio/evidence.md) · [Download the recording](portfolio/ReconPlus-demo.mp4)

![The guided case holds a payout when the report and bank credit disagree](portfolio/held.png)

## Try the case

Start the [local sandbox](portfolio/recovery.md), open the dashboard and choose **Enter sandbox → Guided journey**. Use the default guided roles. All merchants, payments and bank statements are synthetic. No financial credentials are required.

| Action                 | What to check                                                                                             |
| ---------------------- | --------------------------------------------------------------------------------------------------------- |
| Pay with test UPI      | The provider drops its callback. Engineering can follow the original charge until lookup confirms it.     |
| Refund ₹0.01           | ₹1,200.00 less ₹28.32 in fees and the refund leaves ₹1,171.67.                                            |
| Compare statements     | The provider reports ₹1,171.68. The bank received ₹1,171.67. Inspect the held case.                       |
| Apply corrected report | The missing refund appears and the difference reaches zero. The first run stays available for comparison. |
| Rerun reconciliation   | The same five order journal IDs remain. There is no second settlement.                                    |

For a different path, open **Visit store** and retry a declined order. In **Chaos simulator**, compare a normal run with a failure preset. Filter activity by source to keep the guide, sample records and experiments distinct.

## Architecture

```mermaid
flowchart LR
  UI[React console] --> Guest[Visitor gateway] --> Ops[Operations API]
  Ops --> Pay[Payments] --> Provider[Simulated provider]
  Provider --> Intake[Webhook intake] --> Bus[Redpanda]
  Pay <--> Bus
  Bus --> Ledger[Ledger]
  Ledger --> Bus
  Bus --> Recon[Reconciliation]
  Ops --> Recon
```

Service owners persist their records in PostgreSQL. An outbox stores outgoing events in the same transaction as the business change. Consumers record previously handled events to tolerate retries.

<details>
<summary>Explore the event trace and failure simulator</summary>

![Payment event trace](docs/console/trace-desktop.png)

![Controlled experiments](docs/console/lab-desktop.png)

</details>

## Verification

Run `npm ci --ignore-scripts`, `npm run check` and `npm run console:build` from the repository root. The [workflow](.github/workflows/quality.yml) checks Node 22, 24 and 26. Docker integration and browser tests run separately.

In a [local synthetic benchmark](portfolio/evidence.md), 15,000 payment requests were admitted over ten minutes. Replaying 1,000 signed callbacks added zero receipts or journals. The benchmark measured the backend separately from the single-visitor demo.

## Engineering choices

- The React and TypeScript console follows one payment across the store, event trace, ledger and reconciliation views.
- Node.js services use PostgreSQL transactions and Redpanda's Kafka-compatible event stream. Integer paise keep the one-paisa discrepancy visible.
- A visitor gets exclusive use of a disposable environment. Waiting protects visitors from sharing ledger state but adds a delay between sessions.
- The synthetic gateway makes missing callbacks and retries reproducible. Real payment rails, compliance certification and production availability are outside the scope of this project.

See the [developer reference](LOCAL-REFERENCE.md) for individual services and the separate operator console. The recorded trial address is temporary and is intentionally omitted.
