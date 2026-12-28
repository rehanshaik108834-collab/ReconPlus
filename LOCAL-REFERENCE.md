# ReconPlus

ReconPlus is a local payment reconciliation project for synthetic INR payments.
The current release includes local infrastructure, [shared libraries](docs/architecture/shared.md),
the [Chaos Gateway](apps/chaos-gateway/README.md), the
[merchant payment API](apps/payments/README.md),
[signed webhooks](apps/webhook-intake/README.md),
[payment recovery](apps/payments/RECOVERY.md), the
[double-entry ledger](apps/ledger/README.md),
[full and partial refunds](apps/payments/README.md#refunds) and
[three-way reconciliation](apps/reconciliation/README.md).

## Local release

Start with the [isolated startup and demo guide](docs/release/README.md).
It explains how to protect an existing checkout and keep its Docker images,
volumes and credentials separate. The commands below use default ports.
Review the [architecture diagrams](docs/release/architecture.md) and
[release checks and measured results](docs/release/verification.md).

## Operations dashboard

Start Docker Desktop and run `npm run console:up` from the project root.
Open [ReconPlus](http://127.0.0.1:4000/overview) and sign in with a demo
account from the [console guide](apps/console/README.md). Use
`npm run console:test` to exercise the browser workflows in isolation.

Follow the [live operations walkthrough](apps/console/README.md#live-operations-walkthrough) to create seeded payment bursts, recover dropped callbacks and replay a held delivery.

[Desktop overview](docs/console/overview.png) · [Mobile view](docs/console/mobile.png) · [Sign-in](docs/console/login.png) · [Burst review](docs/console/burst.png)

## Operations API

Phase 11 adds a [local operations API](apps/ops-api/README.md). Run
`npm run ops:up` for the loopback API and its event worker, or
`npm run ops:test` for the isolated integration suite. Check the
[development tracker](DEVELOPMENT-TRACKER.md) for verification status.

## Reliability checks

Phase 14 passed in one uninterrupted [full benchmark](docs/reliability/results.md)
on 17 December 2026. See [START-HERE.md](START-HERE.md) to rescore the
transferred evidence offline. Run `npm run load:smoke` for a short isolated
test or follow the [benchmark guide](docs/reliability/README.md) for a fresh run.

## Verify a settlement

Use `npm run recon:up` to start the full private flow through bank receipt
and allocation. Use `npm run recon:test` for an isolated walkthrough with
independent provider and bank files, payout holds, corrected evidence,
replays, a post-payout refund and a 100-payment settlement batch.
Run one Docker suite at a time. Stop the demo before starting an isolated suite.

## Simulate a payment

Use `npm run ledger:up` to start the payment flow with the ledger, journal
publisher and private report API. Run `npm run ledger:test` for the database
and end-to-end accounting checks. Then run `npm run ledger:scenario` for the
100-payment recovery and posting scenario. Run one Docker suite at a time.

Run `npm run refunds:test` to exercise concurrent refund requests, gateway
failures, signed callbacks, lost responses and linked journals. The isolated
suite includes a one-minute wait for a missing callback. Use `npm run ledger:up`
for an interactive refund flow on the private Compose network.

Use `npm run webhooks:up` (also available as `npm run payments:up`) to start
checkout, the simulator, webhook intake and both event workers on the private
Compose network. A signed confirmation moves a matching PENDING payment to
CAPTURED and its order to PAID. Run `npm run webhooks:test` for an isolated
walkthrough including duplicate callbacks, conflicting evidence and outages.
Use `npm run payments:test` to check admission under 100 concurrent requests
and recovery after a checkout process crash.

Use `npm run recovery:test` to exercise dropped callbacks, provider outages,
a consumer restart, quarantine and authenticated replay. The isolated test
includes a real one-minute wait for the payment sweeper.

With Docker Desktop running, use `npm run gateway:test` for a self-contained
demo of synthetic charges, signed callbacks, failures and restart recovery.
Use `npm run gateway:up` to run the private simulator on its own.

## Verify a checkout

Use npm with Node 22.13+ on the 22 line, Node 24, or Node 26. The target Linux
runtime is Node 26. Run from the repository root.

```sh
npm ci --ignore-scripts
npm run check
```

On Windows, use `npm.cmd` if PowerShell blocks npm scripts. No credentials,
environment file or running database are required. Keep local secrets out of
version control. Only safe defaults belong in `.env.example`.

The check runs ESLint, Prettier in check mode, TypeScript over JavaScript
without emitting files, and Vitest. Run `npm test` for tests alone or
`npm run format` to apply formatting. Commit the root lockfile with dependency
changes. Keep workspace packages private and use ESM.

## Project map

- `apps/` holds the five domain services, operations API and React console.
- `packages/` holds shared libraries and workspace manifests.
- `tests/foundation/` verifies npm package resolution and the environment example.
- [Architecture](RECONPLUS-DESIGN.md) describes the proposed system.
- [Development tracker](DEVELOPMENT-TRACKER.md) defines phase order and approval gates.

## Local infrastructure

Use Docker Desktop with Linux containers and Compose. Run from the repository
root with the default Compose project name. The tooling image targets linux/amd64.

```sh
npm run infra:up
docker compose ps
npm run infra:migrate
npm run infra:test
npm run shared:test
npm run infra:down
```

- **Start** generates local credentials on first use, builds the tools image,
  applies migrations and waits for PostgreSQL, Redpanda and Console. The
  migration container exits successfully after provisioning. Use
  `docker compose logs migrate` for its report.
- **Inspect** [Redpanda Console](http://127.0.0.1:18080). Override
  `CONSOLE_PORT` in a local .env if needed. Console is loopback-only and
  unauthenticated. Keep it on a trusted machine. The development broker uses
  plaintext on the Compose network. PostgreSQL and Kafka have no published ports.
- **Migrate** reruns the numbered SQL in `infra/postgres` against all six databases.
  Add new files in sequence. Never edit applied migrations. The runner serializes
  provisioning, verifies SHA-256 checksums and commits each file and history row
  together. Only shared database setup belongs here. Domain tables belong to
  the owning service in its feature phase.
- **Test** temporarily restarts this project's database and broker. Run on an
  idle local stack. The test uses a uniquely named topic and removes it afterward.
  It verifies isolation, rollback, real Kafka delivery, persistence and Console.
- **Shared integration tests** run after infrastructure startup. They use a
  disposable database, login and broker topic on this local stack. The test
  profile requires the local tools image built by `npm run infra:up`.
- **Stop** removes containers and the network while retaining both named volumes.
  Keep the matching ignored `.secrets/` directory. Losing credentials requires
  recovery from a backup or deliberate administrator rotation. Never share
  these files. Git exclusions do not disable cloud folder synchronization.

Internal endpoints are `postgres:5432` and `redpanda:9092`. Each database uses
the service name plus `_db`. The runtime role has the service name, and the
separate schema owner adds `_migrator`. Runtime users receive schema usage
and require explicit grants for future objects.

The tooling has its own Linux dependency lockfile. When changing the Node ABI
or Confluent client version, update the official binary URL and release digest
in the tooling Dockerfile together and rerun the full infrastructure test.
