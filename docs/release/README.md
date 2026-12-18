# ReconPlus release guide

ReconPlus demonstrates how a synthetic INR payment becomes a verified bank settlement. Start with a missing callback, recover it, then follow the payment through the books to its payout. The [verification record](verification.md) distinguishes the current regression results from the earlier performance measurements.

## Start an isolated copy

Extract the archive to a **new, private directory outside cloud sync**. Open the inner ReconPlus folder containing `package.json`. Use Node 22.13+ on the 22 line, 24 or 26, npm, and Docker with Compose and Linux amd64 containers. Start Docker Desktop on Windows. Allow downloads for the first install and build. Use synthetic data only.

Each copy needs a unique Compose project, image tag and free loopback ports. Check existing stopped projects with `docker compose ls -a` and images with `docker image ls`. Change the example suffix and ports if occupied. Keep these values with this copy and set them in every new shell, including for shutdown. Without overrides the defaults are `reconplus`, `local`, 4000 and 18080. Two copies using defaults can share databases and replace each other's images.

**PowerShell**

```powershell
$env:COMPOSE_PROJECT_NAME = 'reconplus-demo-15a'
$env:RECONPLUS_IMAGE_TAG = 'demo-15a'
$env:OPS_PORT = '14150'
$env:CONSOLE_PORT = '18150'
```

**Bash**

```sh
export COMPOSE_PROJECT_NAME=reconplus-demo-15a RECONPLUS_IMAGE_TAG=demo-15a
export OPS_PORT=14150 CONSOLE_PORT=18150
```

Run the following commands one at a time. Stop on any failure. Use `npm.cmd` if PowerShell blocks npm scripts.

```sh
npm ci --ignore-scripts
npm run check
npm run console:up
docker compose --profile demo ps
```

Open [Operations](http://127.0.0.1:14150/overview) using your OPS_PORT. The [readiness endpoint](http://127.0.0.1:14150/health/ready) should return 200. Initial provisioning creates random local passwords and an empty dashboard. Read your own password privately from the matching file in the [account table](../../apps/console/README.md#accounts-and-workflows). Never paste passwords into a log or a handoff. CONSOLE_PORT is for the optional Redpanda management UI started by `npm run infra:up`. It is unauthenticated and should stay on a trusted machine.

## Demonstrate recovery and settlement

1. Sign in as **admin**. Open Simulator, keep seed 42 and Normal processing, then choose **Create scenario**. Use Razorpay UPI, three payments and the option to hold the first callback. Start the burst and save its job URL.
2. Open **Review payment 1**, verify the simulated hold and replay with a reason. Expect **Applied** and **Resolved**. Reopen the job and inspect all three payments. Find the action in Audit.
3. On a new scenario select **Drop callbacks**, leave the hold off and start three payments. Allow around a minute for provider lookups. Expect three recoveries without a second charge. Repeat **Mixed** twice with the same seed, count and gateway to compare outcomes by position. Each job has a distinct identity.
4. In Simulator select the gateway and IST day containing the captures. Generate a clean payout and download the provider report and bank statement separately. Use a fresh scope for a clean comparison. An earlier mixed or incomplete batch on that day may also affect the run.
5. Sign in as **operator**. Import both files under the same scope, using the payout reference for the provider and a separate statement reference for the bank. Wait for both imports to be Ready. Start reconciliation. Inspect each payout and case. A completed comparison can contain held payouts.
6. Use **finance** to compare journals and posting completeness. A **viewer** can trace payments but cannot authorize a refund. Admin alone cannot authorize refunds either. For a repeatable one-paisa shortfall, use `npm run recon:test` in the isolated test sequence below.

See the [console walkthrough](../../apps/console/README.md#live-operations-walkthrough) for navigation and the [service contracts](../../apps/ops-api/README.md) for roles and retries.

## Stop safely and diagnose a failure

In the same shell run `docker compose --profile demo stop`. Use `npm run console:up` with the same settings to resume. Alternatively `npm run infra:down` removes this project's containers and network while retaining named volumes. Keep the matching `.secrets` directory private. Never delete volumes or regenerate credentials to fix a login. Never run global cleanup on a shared engine.

| Symptom                                | Check and response                                                                                                                                                                                                                                                                       |
| -------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Startup fails                          | Check Docker, free ports, project and tag. Inspect `docker compose --profile demo ps -a` and `docker compose logs --tail 30 migrate` locally. A successful one-shot migration exits 0. Stop on a checksum mismatch. Restore the matching migration history before retrying.              |
| Sign-in or command rejected            | A first unsigned GET to `/api/v1/sessions/current` returns 401. Sign in with the original account. For 403 check the exact loopback origin, role and CSRF token. Wait after 429. Editing a seed file does not rotate a stored password.                                                  |
| Response lost or view stale            | Retry the same command with its original idempotency key, body and precondition. A 409 requires investigating the conflicting intent. A 412 requires refreshing the resource and reviewing the change before resubmission.                                                               |
| Polling or pending payment             | While visible, the dashboard polls every five seconds if the live worker disconnects. Check the worker, broker, provider and lookup history. After 15 minutes inspect escalations. Follow the [owner replay procedure](../../apps/payments/RECOVERY.md) for an actual quarantined event. |
| Balance, journal or payout discrepancy | Stop the affected writer, preserve inputs and audit evidence, check completeness as well as balance, and investigate the oldest unconfirmed movement. Correct evidence by revision and rerun. Changing a case state cannot move money.                                                   |

## Repeat the release checks

Use a fresh isolated extraction with the settings above. Run `npm ci --ignore-scripts`, `npm run check` and `npm run console:build` first. Run each remaining command separately. The infrastructure test restarts this project's database and broker. Run it only against a disposable verification stack. The owner suites create and clean up their own UUID projects. Keep one Docker suite active at a time. Windows browser tests use installed Chrome by default.

```sh
npm run infra:up
npm run infra:migrate
npm run infra:migrate
npm run infra:test
npm run shared:test
docker compose stop console postgres redpanda
npm run gateway:test
npm run payments:test
npm run webhooks:test
npm run recovery:test
npm run ledger:test
npm run ledger:scenario
npm run refunds:test
npm run recon:test
npm run ops:test
npm run console:test
```

Follow the [offline rescore](../../START-HERE.md#verify-the-transferred-evidence) to reproduce the measurements from saved inputs. The [restore drill](../reliability/README.md#restore-drill) used six database snapshots and replay in isolation. The archive contains the evidence and source only. It cannot restore another installation's accounts or payments. For recovery, keep writers paused, restore into isolated databases, compare migration histories and provider references, replay missing projections, repeat the replay to check idempotency and reconcile all control totals before resuming. Named volumes alone provide no backup guarantee.
