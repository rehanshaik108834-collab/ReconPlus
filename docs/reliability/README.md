# Local reliability checks

Phase 14.5 passed on 17 December 2026. See the [measured results](results.md)
and [full report](phase-14.5.json). The transfer ZIP includes the raw stage
files, resource samples and control summaries in the matching
`coverage/load/<project-id>/` directory. This directory is ignored by Git.
Keep a copy of the ZIP for offline verification.

From the extracted root, use the existing scorer without starting Docker.

```sh
npm run load:report -- reconplus-load-2142bb76-65a3-431a-8dfe-240f984f162b
```

Expect exit 0, `issues: []`, `resumed: false`, `interrupted: null` and
`unscored: 0`. The raw regenerated `report.json` has SHA-256
`093d1dc3a4feed24bf5a5899730f199683ad6dd731d903f8e44adcc8f0eaeb5e`.
The published JSON uses repository formatting and contains the same data.

Use only synthetic data. Run from the repository root with the prerequisites in
the [project guide](../../README.md). Start Docker Desktop with Linux containers.
Reserve an idle machine with enough RAM and disk space for the service stack,
the database archives and a second copy of all six databases.
Keep the machine awake and the lid open through the final restore. Modern
Standby can interrupt both the workload and the resource sampler.

## Run the benchmark

- `npm run load:smoke` sends 1,000 requests over 40 seconds.
- `npm run load:burst` follows smoke with 100 simultaneous requests and
  verifies financial controls. Use it to investigate short spikes.
- `npm run load:test` includes smoke, 15,000 scheduled payments at 25/s,
  100 concurrent requests, 1,000 signed retries using 20 workers, one
  10,000-line payout import and its retry, and a 30-minute soak at 2/s.
  It then drops 20 callbacks on purpose and runs a restore drill. Allow at
  least 45 minutes. Keep the first payment stages within one IST business day.
- `npm run load:report -- <project-id>` rescans a completed full run under
  `coverage/load/<project-id>/`. The console prints the project ID at startup.
  A missing control or missed target causes a nonzero exit. Inspect
  `report.json` and individual stage files for the evidence.

The runner creates a unique Compose project with independent volumes and
no public operations port. Secrets come from the local synthetic setup.
The load driver runs on the private network. Only the benchmark has read
access across service databases for comparisons. It sends all payments through
the operations API. The mock gateway uses the internal signed intake endpoint.
The duplicate test uses the public webhook route. The import uses the
reconciliation service's finance and reader credentials.

The load overlay runs two operations API and two payment HTTP replicas.
All other services run as single instances. Each application container has
a 256 MiB limit. The driver gets 768 MiB and Redpanda gets 1,280 MiB.
PostgreSQL gets 1,280 MiB, including 384 MiB of shared buffers. The overlay
uses compressed write-ahead logging (WAL), a 2 GB WAL target, a 15-minute
checkpoint timeout and a 400 microsecond commit delay when another transaction
is active. The runner records the effective settings and
requires fsync, synchronous commits and full-page writes. These changes are
scoped to the isolated benchmark. The service health probes run every two
seconds during startup (up to 45 seconds), then every 30 seconds after
readiness. This reduces the overhead of spawning probe processes while
the benchmark is running. The application health checks and queue sampling
remain enabled.

By default the runner removes only its own containers and volumes on exit.
`LOAD_CPUSET` optionally pins test containers to a valid CPU range.
`LOAD_API_CPUSET` overrides this range for the driver and the operations and
payment HTTP servers. `LOAD_POSTGRES_CPUSET` overrides it for PostgreSQL.
Leave all three unset to use the Docker engine defaults. On the 16-vCPU
test host the separate burst diagnostic used `LOAD_API_CPUSET=0-7`,
`LOAD_POSTGRES_CPUSET=8-11` and `LOAD_CPUSET=12-15`. Check available CPU
IDs before reusing these settings on another machine.
`LOAD_PREBUILT=yes` skips the build. Only use it with images built from
the exact source being tested. The report records image IDs for comparison.
Setting `RETAIN_FAILED_LOAD=yes` keeps a failed project for local diagnosis.
Use `LOAD_RESUME` with its exact project ID only at a clean stage boundary
with the original services, volumes and evidence intact. Completed workloads
are read from disk. A partially submitted stage needs a fresh run. A resumed
run retains the fixture and must be disclosed separately from continuous
measurements. Clear these environment variables before starting a fresh test.

## What the numbers mean

The Node driver uses seed 14042, unique order references and integer INR
paise. Three of every four requests use mock UPI and one uses mock cards.
For timed stages it schedules arrivals against a monotonic clock with a cap
of 32 in flight. A delay over one second shifts later arrivals to avoid an
accidental burst. The elapsed time includes stalls and waiting for responses.
A rate shortfall over 1% fails the test. Attempts are never silently retried.
Smoke, sustained traffic and the burst share a driver process. Between stages
it closes all database and HTTP connections and discards the DNS result.
The burst times all 100 requests from one start, including DNS, fresh TCP
connections and response parsing. All 100 client operations must overlap
before the first completes. Queue sampling uses a separate connection.

- **Admission** measures the client request through a parsed 202 response with
  a payment ID. Accepted throughput divides these unique responses by send
  time. Database commits are counted separately. A timeout can leave a durable
  payment. Resolve it with the same idempotency key.
- **Webhook acknowledgment** measures the gateway's HTTP round trip to intake
  for the first successful delivery per event. Unplanned repeat successes
  and failed attempts both fail the stage. The deliberate duplicate
  flood measures client round trips through the operations API.
- **Journal latency** measures capture event time to the capture journal's
  recorded time for IDs returned to the client. It excludes initial dispatch.
  An independent financial comparison covers all committed payments.
- **Drain** waits for captures, delivery outcomes, receipts, sealed journals
  and projected facts. Completed throughput includes drain time. Final
  verification additionally checks unpublished work and unresolved failures.
- **Sampling** uses nearest-rank percentiles. SQL snapshots every ten seconds
  plus the send boundary measure pending counts, oldest age and waiting locks.
  These are independent reads and can straddle commits. Docker stats sample
  the service containers, PostgreSQL and Redpanda roughly every 17 seconds.
  CPU is summed across containers, where 100% represents one logical CPU.
  Memory excludes the driver, Docker VM overhead and host applications.
  Free host memory is recorded separately.
  Brief peaks and the entire burst may fall between samples.
- **WAL activity** reports the change in cluster-wide write count, bytes
  and cumulative write and sync time during each stage. PostgreSQL updates
  these counters asynchronously. The total includes background activity and
  concurrent writes can overlap in time.

Targets are admission p95 below 300 ms, webhook p95 below 200 ms, capture
journal p95 below five seconds and every deliberately dropped callback
recovered within 90 seconds of pending. Failures, missing samples and
exhausted retries remain visible even if financial controls pass.

## Restore drill

After drain, compare merchant orders and provider operations by reference,
check the delivery archive and lookup history, recompute fee and tax in
integer paise, and match both sealed journals and their projected facts.
Check the imported file hash, normalized lines and operations audit history.

Back up reconciliation first, then admit one probe and verify the complete
live checkpoint. Stop service writers and dispatchers. Dump the other five
databases. Restore with failure on SQL errors into isolated database names
on the test PostgreSQL instance using the existing roles. Compare both
migration histories, then use the real reconciliation handler to replay the
three missing payment events and two ledger events from the retained outboxes.
Repeat all five and require unchanged inbox counts and identical controls.
No live consumer offsets are changed. The drill covers logical recovery in
one local cluster. It does not establish crash recovery, independent off-site
backups, point-in-time recovery or production recovery objectives.
