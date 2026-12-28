# ReconPlus

**Why did a ₹1,200 payment leave a merchant one paisa short on paper?**

The customer paid once. The provider lost the confirmation. Later, its settlement report left out a refund. ReconPlus lets you trace both failures from checkout to the bank statement, correct the report and prove that replaying it leaves the books unchanged.

[Watch the captioned demo](portfolio/ReconPlus-demo.mp4) · [Trace the architecture](portfolio/architecture.md) · [Check the measurements](portfolio/evidence.md) · [Run and recover locally](portfolio/recovery.md)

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

## Engineering choices

- The React and TypeScript console follows one payment across the store, event trace, ledger and reconciliation views.
- Node.js services use PostgreSQL transactions and Redpanda's Kafka-compatible event stream. Integer paise keep the one-paisa discrepancy visible.
- A visitor gets exclusive use of a disposable environment. Waiting protects visitors from sharing ledger state but adds a delay between sessions.
- The synthetic gateway makes missing callbacks and retries reproducible. Real payment rails, compliance certification and production availability are outside the scope of this project.

See the [developer reference](LOCAL-REFERENCE.md) for individual services and the separate operator console. The recorded trial address is temporary and is intentionally omitted.
