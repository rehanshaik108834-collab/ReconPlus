# Operations API

Phase 11 serves the synthetic demo merchant through one loopback endpoint.
The edge owns identity, command receipts, audit entries and a failure index in
`ops_db`. Payments, intake, ledger, reconciliation and the simulator own their
business data. The edge only calls allowlisted service routes. Its event
worker reads quarantine notices, payment movements, journals and
reconciliation events in group `ops.dlq.v1`.

## Local use

Run `npm run ops:up`. The default base URL is
`http://127.0.0.1:4000/api/v1`. Set `OPS_PORT` before startup to change
the loopback port. Readiness is available at `/health/ready`.
Run `npm run infra:down` to stop the stack and retain the data volumes.
Use `npm run ops:test` with the demo stopped for a separate disposable stack.

First provisioning creates one local account per role. Each password comes
from its own ignored file, such as `.secrets/ops_viewer` for username
`viewer`. Only the migration process needs all four passwords. The application
uses salted Argon2id hashes. Reapplying migrations preserves existing accounts,
role changes and password hashes. Keep the secrets and persistent volumes
together. Editing the original seed file does not rotate a password.

| Role     | Permissions within the demo merchant                                                                        |
| -------- | ----------------------------------------------------------------------------------------------------------- |
| viewer   | Read overview, payments, timelines, refunds, imports, runs, payouts, cases, failure metadata and job status |
| operator | Viewer access plus file imports, runs and ordinary case actions                                             |
| finance  | Operator access plus detailed ledger reports, refunds and risk acceptance                                   |
| admin    | Viewer access plus targeted replay, audit reads and demo controls                                           |

Accounts may hold multiple roles. Permissions combine across assigned roles.
The server reads active roles and account status on each authenticated request.
Administrative rights alone do not authorize refunds or detailed ledger access.

## Browser contract

1. Send `POST /sessions` with JSON fields `username` and `password` from the configured origin. Use the same origin for every browser write. The response sets an HttpOnly, SameSite Strict cookie and returns `user` with `id`, `username` and `roles`, plus `csrfToken`. HTTPS uses Secure cookies. Development HTTP is limited to loopback.
2. Send the cookie on subsequent requests. Use `GET /sessions/current` to refresh the local user and CSRF state. Keep the CSRF value in memory. Send it in `X-CSRF-Token` for writes including `DELETE /sessions/current`, which revokes the session. Sessions expire after 30 minutes idle or 8 hours total. Login limits per minute are five attempts per username and 30 per client address. Authenticated requests are capped at 300 per user per minute.
3. Send a fresh `Idempotency-Key` for each business command. Repeat the original key, body and precondition on a network retry. Reordering JSON fields or changing a multipart boundary preserves identity. Changed input returns 409. Successful admission responses are retained for the demo dataset. Owner requests use a stable key scoped to user, operation and target. An interruption after owner commit can be recovered by retrying the same command.
4. Refund, case and replay commands require the exact `If-Match` value from the resource's GET response and a reason in the body. A stale command returns 412. Refresh and review before creating a new command. Payment version and refund sequence are checked under the payment row lock. Callers using a merchant bearer token can omit the precondition.

Requests with merchant credentials on payment and refund paths keep their
merchant identity. Checkout and new attempts always require merchant
authentication. Signed callbacks under `/webhooks/{gateway}` preserve the
original body and signature headers. Browser roles cannot create merchant
credentials or supply internal service tokens.

## Routes and data interpretation

- `GET /overview?from=...&to=...` accepts UTC timestamps. The interval includes the start and excludes the end for captures, successful refunds and applied recovery lookups. Pending age uses `oldestPendingAt`. Intake counters are cumulative. Balance and net expectation snapshots use the shared `asOf` cutoff. Expected net comes from payment amounts less fees, tax and successful refunds. The signed unexplained difference subtracts bank receipts and outstanding receivables from that expectation. Posting delays and unallocated credits may affect it. A missing source is null and sets `partial`. Monetary fields are string paise.
- `GET /payments`, `GET /payments/{id}`, `GET /refunds/{id}` and `POST /payments/{id}/refunds` follow the [payment contract](../payments/README.md). Browser detail adds settlement progress. `GET /payments/{id}/timeline` returns newest-first payment, refund, callback and recovery observations, 50 per cursor page. Related journal references and settlement movements are separate bounded lists with truncation flags. Journal lines require finance access.
- `GET /ledger/accounts`, `/ledger/journals`, `/ledger/trial-balance` and `/ledger/controls` follow the [ledger guide](../ledger/README.md).
- `POST /imports`, `GET /imports/{id}`, `GET|POST /reconciliation/runs`, `GET /reconciliation/runs/{id}`, `GET /payouts/{id}`, `GET /exceptions`, `GET /exceptions/{id}` and `POST /exceptions/{id}/actions` follow the [reconciliation guide](../reconciliation/README.md). The upload limit is 10 MiB plus 16 KiB for form framing.
- `GET /failures` accepts `group`, `status`, `from`, `to`, `cursor` and `limit`. `GET /failures/{id}` reads the owning consumer's current status and history. `POST /failures/{id}/replays` takes `expectedConsumer` and `reason`. Only the registered consumer can replay its archived message. Inspect the returned `result` and `auditId`. An accepted replay may leave invalid data quarantined. The list reflects the last observed state and detail refreshes resolved status.
- `GET /audit` filters by `actor` or `correlationId` with `cursor` and `limit`. The runtime role cannot update or delete audit entries. The audit records action, target, reason, user, request, correlation, result and time. Use synthetic reasons without credentials or personal details.
- Demo-only commands are `POST /chaos/scenarios`, `/chaos/clock` and `/chaos/payouts`. Retrieve status from `GET /jobs/{id}` and the admin-only artifacts from `GET /chaos/payouts/{id}/provider` or `/bank`. Controls require `DEMO_CONTROLS=true` and are disabled in production mode.

The stack is for trusted local synthetic data. Production deployment, tenant
isolation and multi-merchant authorization are outside this demo. The edge
serves the [operations dashboard](../console/README.md). Payment list
queries support exact `search` by order, payment or provider reference,
and `status=OPEN` for created and pending attempts. Overview activity
groups attempts by creation date in IST for at most the latest 31 days
of the requested interval.

## Live updates and demo bursts

The same-origin Socket.IO endpoint uses WebSocket transport, the HTTP-only
session cookie and an in-memory CSRF proof in the connection auth object.
Only the server publishes messages. A client business event closes the socket.
The server rereads session status and roles before delivering each batch
without renewing idle expiry. Journal hints require the finance role.

The event worker validates committed records and sends hints via PostgreSQL
`NOTIFY` to the edge. One of the five edge pool connections listens for
notifications. Every 750 ms the edge combines changes by entity, keeping
the latest version. A batch above 256 entities requests a full refresh.
Each hint contains only `kind`, `id`, `version` and `time`. A heartbeat every
three seconds lets the browser detect a stalled worker. After ten seconds of
silence the dashboard falls back to polling. HTTP responses remain authoritative.

With demo controls enabled, an administrator can submit `POST /api/v1/chaos/bursts`
with `scenarioId`, `gateway`, an integer `count` from 1 to 100 and optional
`holdFirst` (default false). Use the same CSRF and idempotency headers as
other commands. The edge checks the scenario with the simulator, then calls a
private payments endpoint with a separate credential. Payments admits the
whole batch in one transaction. A retry returns the same 202 receipt with
`jobId`, `scenarioId`, `gateway`, `count` and `status` of `QUEUED`.
The administrator can fetch `GET /api/v1/jobs/{jobId}` for current counts,
payment links and held delivery IDs. An unresolved hold is replayed through
the existing consumer-specific replay endpoint. The public merchant checkout
schema does not accept scenario overrides.
