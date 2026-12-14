# Shared interfaces

Use ESM imports with the package name and file, such as
`@reconplus/contracts/index.js`. Each service declares its own dependencies.
The application entry point owns network connections and process signals.

## HTTP and configuration

- Call `configuration(env, {database, kafka})` at startup. Supply NODE_ENV,
  SERVICE_NAME and PORT. LOG_LEVEL defaults to info. Require DATABASE_URL
  and KAFKA_BROKERS only for processes using them. Keep secrets out of logs.
- Mount requestContext(logger) before Express parsers. Return JSON resources
  for successful requests. Mount problemHandler last. Use ApiError for expected
  failures. Only use fixed log messages and non-sensitive operational fields.
- Reuse the OpenAPI 3.1 object exported by contracts/http.js. Document each
  service route under /api/v1 before adding its handler. Require Idempotency-Key
  on business commands. Pass correlationId to downstream requests and events.
- Mount lifecycle dependency probes at /health/live and /health/ready on the
  private interface. Checks should honor their AbortSignal. On termination,
  call shutdown with ordered async steps to stop listeners, drain workers,
  disconnect messaging and end pools. Stop claiming work when accepting is false.

## Money and signatures

Use canonical integer strings for INR paise at boundaries. Validate currency
in the owning schema. parsePaise rejects zero and negatives unless explicitly
allowed. feePaise rounds half up for each component. Serialize BigInt with
String before sending JSON. Never convert a paise amount to Number.

Sign Unix seconds, a dot and the unmodified body bytes. Verify using a key ID
from a trusted map of at least 32-byte keys and a 300-second clock tolerance.
Use exact raw bytes before parsing JSON. Durable event deduplication remains
necessary even for valid signatures. These rules apply to the simulator.

## Transaction and event delivery

1. Create a bounded pg pool with an idle error handler. Default capacity is
   five connections per process. The payment HTTP server uses six and retains
   up to five idle connections. Budget all replicas and workers together.
2. Within transaction(pool, work), lock the aggregate, increment its sequence
   and enqueue with the same client. Use a stable partition key and monotonic
   sequence per producer, aggregate type and ID. Never perform external I/O
   inside the transaction. A commit timeout requires checking durable state.
3. Define v1 payloads with eventContract(type, payloadSchema). Validate at
   production and consumption. Envelope IDs are UUIDs, times are UTC and
   causationId and traceparent may be null. Data must contain JSON values.
   Only include normalized non-secret facts. Preserve additive fields.
   Breaking changes require a new topic version and migration.
4. Use relayBatch with batchPublisher and all acknowledgments. Each claim
   leases up to 32 independent stream heads. Workers immediately claim again
   after a full batch, wait 50 ms after a partial one and 100 ms when idle.
   A topic send may succeed before
   a later send fails, so a retry can deliver the same event twice. Each
   blocked stream waits for its head, with jitter around 1, 4 and then 16
   seconds. Use relayOne with publisher for one record per claim.
5. Keep each partition sequential with autoCommit and eachBatchAutoResolve
   disabled. Workers process up to three partitions concurrently, or six for
   reconciliation across payment and ledger topics. With durableBatches, resolve
   an offset only after persistence and a check that the batch is still current.
   Flush resolved offsets together every 200 ms when there is work. A crash
   before a flush can replay records, so inbox deduplication is essential.
   The lock_delivery function takes the delivery lock, checks the failure
   record and serializes eligible work by payment before testing dependencies.
   For validated AttemptCreated and Pending notifications, ledger and
   reconciliation need only an inbox entry. The record_progress function
   uses those same checks. Existing deliveries, conflicts and blocked payments
   use the full recovery handler.
   Persist with consumeOnce using a stable consumer name. Apply business writes
   with the supplied client. JSONB equality distinguishes exact redelivery from
   conflicting content. Consumers must also enforce business identity across
   different event IDs. On failure, signal the supervisor to stop and recreate
   the consumer. Never advance the offset until effects or quarantine are durable.
   Consumers that quarantine malformed bytes can use rawSubscriber and validate
   the original delivery themselves. Use consumeIn with an existing transaction
   to commit the inbox, effects and failure resolution together.
6. Worker leases coordinate scheduling. Only a live matching token can release
   a lease. Protect external operations with stable idempotency keys even when
   a lease expires. Outbox completion checks the token and expiration again.

## Verification

Run npm run check for static checks and isolated tests. After npm run infra:up,
run npm run shared:test for actual database and broker tests. Test resources use
unique names. The test container alone needs an admin credential to provision
and clean up its disposable database. Runtime services use restricted logins.
