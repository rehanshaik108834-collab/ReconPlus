# ReconPlus operations console

Run `npm run console:up` from the root with Docker Desktop running. Open
[the console](http://127.0.0.1:4000/overview) on the same machine. Use
`127.0.0.1` and the configured `OPS_PORT` for origin checks. The operations
API serves the built React application and the JSON endpoints together.
The demo uses synthetic INR data for a single merchant. A new database
starts empty. An empty chart is expected until payments arrive.

## Accounts and workflows

Use the username in the first column and the contents of its local file.
Keep these credentials private. Never put them in a frontend environment file.

| Username | Password file           | What to try                                                                                                   |
| -------- | ----------------------- | ------------------------------------------------------------------------------------------------------------- |
| viewer   | `.secrets/ops_viewer`   | Open a payment, compare timestamps and follow settlement evidence.                                            |
| operator | `.secrets/ops_operator` | Upload reports, run reconciliation, assign cases and investigate differences.                                 |
| finance  | `.secrets/ops_finance`  | Review trial balance and completeness, confirm a refund or accept a case risk. Includes operator permissions. |
| admin    | `.secrets/ops_admin`    | Generate separate provider and bank files, inspect audit events and retry individual failed deliveries.       |

Sign out before switching accounts. Sessions use the [operations API](../ops-api/README.md).
The browser keeps CSRF state in memory, separates cached data by user and
roles, and signs out after 30 minutes without interaction. A server-side
absolute timeout also applies. Use the refresh control to update the current
view. **Live** means the event worker and the socket are connected.
**Polling** means the browser checks active views every five seconds while
visible. Reconnection refreshes the current view. The browser still checks
unfinished jobs and imports periodically.

## Live operations walkthrough

1. Sign in as `admin` and open **Simulator**. For a second view, open **Payments** as a viewer in a separate browser profile. The two profiles need independent session cookies.
2. Select **Normal processing**, keep seed 42 and click **Create scenario**. Its ID fills the burst form. Choose three UPI payments, check **Hold the first payment’s callback for replay** and click **Start burst**. Save the job URL.
3. Open **Review payment 1** when the event has been registered. Verify the consumer and the simulated hold. Click **Replay event**, enter a reason and confirm. Expect **Applied** and **Resolved**. The audit log records the command. Return to the job URL and inspect the three payment histories.
4. Clear the hold option, choose **Drop callbacks** and create a new scenario. Start three payments. They stay pending until the payments worker checks the provider after about a minute. The job counts the recoveries. No manual replay is necessary. The simulator clock changes delivery times, while the payments worker uses elapsed time.
5. Try **Mixed** with a fixed seed and provider. Repeat the run with the same count. Compare outcomes by payment number. The IDs are unique on each run. The seed controls probabilities, so a small run may contain no declines or no drops. Duplicate and late notifications must leave the terminal state intact.

Each burst admits 1–100 synthetic orders. At most 200 unfinished burst
payments can be outstanding. A completed job can include declines. The job
tracks payment outcomes. Ledger and settlement processing can finish later.
Resetting the form leaves previous transactions and scenario IDs intact.
Use a fresh normal scenario for an exercise without faults.

## Reading the numbers

- Source amounts are decimal strings of paise. The UI formats exact rupee values with Indian grouping. Dates, day boundaries and reporting times use IST.
- The overview period changes gross captures, refunds, recoveries and the charts. Captured gross follows confirmation time. Chart bars group attempts by creation day and show count or the captured value of that cohort. Open attempts include created and pending states. Other cards show current balances. A missing service shows a warning and missing figures display as dashes.
- Search payments by exact payment ID, provider reference or order reference. Open a row to see the timeline, refund history and settlement evidence. Review amount, remaining balance, reference and reason before confirmation. If a response is lost, retry the unchanged form. A stale version requires a refresh and a new review.
- The ledger's account selector filters journals. The trial balance covers all accounts at the cutoff. Posting completeness independently compares expected and posted movements.
- In the simulator, select a gateway and date with captures. Generate a payout and download both JSON files. Import them as an operator using the same scope, the payout reference on the provider report, and a separate statement reference for the bank file. Start a run and follow the proof to any exceptions. A held payout can include matched lines. Changing a case state leaves the financial evidence intact.
- Replay outcomes are reported by the event owner. An invalid delivery can remain quarantined after a replay. The console never receives the raw archived message.

## Development and tests

- `npm run console:build` creates the browser bundle. For local development with the API already running, use `npm run dev -w apps/console` and open `http://127.0.0.1:5173`. The Vite proxy supports the configured API port via the shell environment.
- `npm run check` runs the repository checks and strict frontend type checking.
- `npm run console:test` runs Playwright in a fresh Compose project on an available loopback port. It generates test payments, downloads and imports reports, exercises a bank discrepancy and injects one invalid event to check replay. It removes its own data on exit. Run one Docker suite at a time. Windows uses installed Chrome by default. Set `BROWSER_CHANNEL=msedge` to use installed Edge. Other platforms need a Playwright Chromium installation.
- `npm run infra:down` stops the demo and retains its volumes.
