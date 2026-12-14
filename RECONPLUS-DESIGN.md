# ReconPlus — architecture and delivery plan

**Design baseline 1 · 14 December 2026 · Planning only**

This document is the proposed implementation contract for a local, single-merchant INR payment operations system. It supersedes conflicting details in the two ReconPulse drafts. Decisions below are design choices. Performance figures are acceptance targets. No integration, benchmark or deployment has been run.

## 1. Product contract

An operator must be able to answer four questions for any order. Did the customer pay? Was each financial movement recorded once? What was owed after fees and refunds? Which bank transaction proves receipt, or what evidence is missing?

| User | Required outcome |
|---|---|
| Merchant application | Initiate a payment safely through repeated requests, query its outcome and request a refund. |
| Finance viewer | Trace order → attempts → provider evidence → balanced journals → payout → bank credit. See outstanding and unexplained amounts separately. |
| Operator | Investigate stuck payments, import evidence, rerun matching and document resolutions without editing financial history. |
| Demo administrator | Run repeatable failures, inspect failed deliveries and replay a selected event with an audit trail. |

**Release scope.** Local Docker Compose on Windows with Linux containers. Five independent Express domain services, a React operations console, Kafka-compatible messaging, separate data ownership, two simulated providers (UPI and cards), signed callbacks, recovery polling, full and partial refunds, next-day settlement, live investigation and measured load tests. No paid service or live credentials required. Use synthetic data only. No PAN, CVV, UPI PIN, customer bank details or real funds.

**Boundaries.** One currency, one merchant acting as seller, one successful capture per order, no split capture. A failed attempt can be retried explicitly. One payout contains many lines and maps to one bank credit. A payment can have movements in multiple payouts. First release supports positive net payouts. Zero/negative batches, reserves, partial bank transfers, chargebacks, FX and unknown adjustments go to review with original evidence retained. No automatic write-offs. Simulated fee and tax rules are configurable examples. Statutory accounting, tax reporting, real gateway certification, multitenancy and live merchant onboarding require separate design and review.

**Acceptance invariants**

1. A retry with the same intent returns the same operation. Two different requests cannot create two active attempts for one order. An ambiguous provider outcome blocks a new attempt.
2. Acknowledged callbacks are durable. Delivery can repeat. Each economic movement posts once even across distinct event IDs.
3. Every posted journal balances per currency. No historical posting is overwritten. A balanced ledger alone cannot prove completeness.
4. Only independently confirmed bank evidence can produce a bank receipt. No item becomes fully reconciled while required evidence is absent, inconsistent or waiting for the ledger.
5. Every discrepancy has a reason, expected and observed values where known, links to evidence and a review history. A manual action cannot manufacture a match.
6. After recoverable failures stop, work either converges or becomes visible in a queue with an owner and a next action. Permanent uncertainty remains visible.

## 2. Architecture and ownership

Use the proposed service boundaries because independent failure and recovery are central to the demo. Keep business rules in small modules inside each service. Run workers in the same image as their owner, with separate process roles available when scaling. Avoid a service per worker.

~~~mermaid
flowchart LR
  M[Merchant] --> P[Payments]
  U[React console] --> O[Operations API and Socket.io]
  O --> P
  O --> L[Ledger]
  O --> R[Reconciliation]
  O --> G[Simulator]
  P -->|charge, refund, query| G
  G -->|signed callback| W[Webhook intake]
  G -->|provider report| R
  B[Independent bank fixture] -->|statement| R
  W -->|verified evidence| K[(Redpanda)]
  P <-->|facts and observations| K
  K --> L
  L -->|journal confirmations| K
  K --> R
  R -->|approved clearing instructions| K
  K --> O
~~~

| Owner | Modules and interfaces | Sole write authority |
|---|---|---|
| Payments · 4001 | Order API, idempotency, attempt and refund state machines, provider adapters, dispatch worker, status sweeper, callback consumer | Order intent, payment outcome, refund reservations and provider references |
| Webhook intake · 4002 | Raw body verification, provider-specific normalization, durable receipt, duplicate metrics, relay | Authentic callback evidence and publication status |
| Ledger · 4003 | Posting rules, journal writer, reversal validation, account and trial balance queries, control reports | Financial books and journal confirmations |
| Reconciliation · 4004 | Import, normalization, expected movement projection, cutoff scheduler, matching, exception workflow, clearing requests | Evidence associations, run results, case history and settlement progress |
| Chaos gateway · 4005 | Durable mock UPI/card adapters, provider status, delivery scheduler, payout generator, independent bank simulation, seeded scenario runner | Simulated provider truth, bank transfer facts and fault settings |
| Operations API · 4000 | Thin same-origin backend for the UI, identity, authorization, audit, bounded query composition, failed-message registry, Socket.io | Sessions, operator commands and replay audit only |
| React · 5173 in development | Views, forms, live query invalidation | No authoritative business state |

The operations API is an extra edge process packaged with the console. It keeps service credentials and broker access out of the browser. The full demo serves built assets through that process. Only the edge and optional diagnostic tools bind to loopback on the host. Merchant and webhook paths route through the edge to their own authentication handlers, preserving raw bytes. Service DNS names stay internal. No business service depends on the dashboard being up.

**Communication rules.** HTTP handles commands needing immediate admission, provider calls and queries. Redpanda distributes committed facts. No direct cross-database access, distributed transaction or synchronous chain from webhook through accounting. Each business outcome has one authoritative producer. The reconciler reads its own projections. The payments service owns recovery polling because it knows pending attempts even if the event stream is unavailable. The ledger exclusively books settlement. Payments may expose a read-only settlement projection.

### Happy path and recovery

1. Payments validates the caller, canonical request and key. In one transaction reserve the key, lock/create the order, create the attempt, snapshot fee policy, enqueue a dispatch job and record the response and event. Return 202 with a status URL. Never hold a database lock across a network call.
2. A worker commits PENDING before dispatch. Use the attempt UUID as the stable provider request reference. The simulator durably stores one result per reference before responding. A timeout means unknown. Look up by reference, then retry with the same key only if the provider contract allows it. A callback can beat the response. Bind its provider ID once after checking reference, amount, currency and provider. Conflicts go to review.
3. Intake verifies timestamp and HMAC over original bytes, records a unique receipt and outbox row atomically, then acknowledges. A replay of identical evidence returns success. A reused event ID with changed content is quarantined and alerted. Database failure returns 503. Broker downtime only delays delivery.
4. Payments consumes evidence under row lock, validates the transition and records the new version, history, inbox and outbox together. The sweeper sends observations through this same domain handler. Conflicting terminal results trigger authoritative lookup and review. Never decrement a state because a late message arrived.
5. Ledger posts the capture exactly once. Reconciliation independently consumes payment and journal facts. Missing journal evidence stays pending. Dashboards show each stage and its last refresh time.
6. Matching compares expected movements, provider detail and actual bank activity. A confirmed bank credit posts once to a clearing account even when allocations are unresolved. Validated allocations clear receivables. Only ledger confirmations complete settlement. Refunds follow their own cycle.
7. Operations receives committed events and invalidates relevant UI queries. Reconnect triggers a fresh snapshot. Socket loss has no financial consequence.

## 3. Technology decisions

| Area | Baseline | Rationale |
|---|---|---|
| Backend | Node.js 26 LTS, Express 5, JavaScript ESM, JSDoc with checkJs, Zod at boundaries | Preserve the requested JavaScript stack. Check interfaces statically and validate external data at runtime. |
| Storage | PostgreSQL 19, node-postgres, versioned SQL migrations | Explicit transactions, constraints and row locks. JSONB for normalized flexible payloads, bytea for bounded original files and signed bodies. |
| Messaging | Redpanda 26.3 line, compatible Console, @confluentinc/kafka-javascript in Debian-based containers | Retain partitioning, consumer groups, replay and failure testing. Choose a Redpanda-validated client. Test native binary loading in the exact container before committing to patch versions. |
| Coordination | PostgreSQL unique keys, leased jobs and transactional inbox/outbox | One durable decision point for each critical operation. No cache availability dependency. |
| UI | React, Vite, Tailwind, React Router, TanStack Query, Socket.io | URL-driven navigation, cached server data, small local form state, live refresh. |
| Tooling | npm workspaces, Docker Compose, OpenAPI 3.1, JSON Schema, Pino, OpenTelemetry, Prometheus, Grafana | One lockfile, reproducible local startup, reviewable contracts and traceable asynchronous work. |
| Verification | Vitest, fast-check, Supertest, real Compose dependencies, Playwright, k6 | Test domain properties, actual transaction semantics, browser flows and throughput separately. |

**Deliberate simplification.** Defer MongoDB and Redis. The original design has a failure window if a Redis flag is set and the process dies before publishing. A receipt plus outbox closes it. Flexible file formats alone do not warrant another database. Introduce Redis for measured hot reads, distributed rate limiting or multi-instance socket fanout when needed. Keep durable deduplication in SQL. Move large immutable objects to checksum-addressed object storage if file volume warrants it. Never require dual writes for acknowledgment.

Pin exact dependency versions, image digests and migration versions after the initial compatibility test. Use named volumes for database and broker data. Default to one local broker and one PostgreSQL instance with isolated databases. Console and metrics run in optional profiles. This local topology has single points of failure.

## 4. Domain rules and accounting

### State models

| Entity | Allowed lifecycle | Guard |
|---|---|---|
| Order | OPEN → PAID or CANCELLED | Cancel only before dispatch with no live attempt. Refund does not reopen the order. |
| Attempt | CREATED → PENDING → CAPTURED or FAILED | Failure needs definitive evidence. Unknown outcomes remain pending with a review flag. No new charge on timeout. |
| Refund | REQUESTED → PENDING → SUCCEEDED or FAILED | Lock captured payment, reserve amount before dispatch. Sum of successful and reserved refunds cannot exceed capture. Release only after definite failure. |
| Movement settlement | EXPECTED → REPORTED → BANK_CONFIRMED → POSTING → RECONCILED | Evidence may arrive in any order. Derive progress from facts. Open issues block affected allocations. A later discrepancy opens a linked case. |
| Import/run | RECEIVED → VALIDATING → READY or REJECTED. Run QUEUED → RUNNING → WAITING, COMPLETED or FAILED | WAITING resumes on evidence or deadline. Completed runs are immutable snapshots. Reruns link to the prior run. |
| Case | OPEN → INVESTIGATING → RESOLVED or ACCEPTED_RISK | Record actor, reason and supporting evidence. Reopen on conflicting evidence. Accepted risk stays in unexplained totals. |

Version every aggregate change. Use row locks for contested balance decisions and conditional version checks for operator changes. Record previous and next state, cause and observation time. Treat duplicate success as a no-op. A genuine second provider charge is a financial exception even if the order is already paid. Preserve it for investigation and never silently discard it.

### Money policy

Use positive BIGINT paise for amounts and explicit debit/credit sides. Signed amounts are allowed on normalized settlement lines. Use JavaScript BigInt internally and base-10 strings in JSON. Reject decimals, scientific notation, excessive values, unknown currencies and unsafe conversions. Compute percentage charges using integer basis points, half-up per component per movement. Save policy version, base, rate, rounding and calculated values. Never derive expected fees from the statement being tested.

The demonstration assumes the merchant is the seller and a capture represents an earned sale. Use a simplified tax expense bucket. Review account mapping before any real use. A fee is debited as an expense. The original example credits an expense and nets revenue, which conceals the gross sale.

**Worked example.** ₹1,200 captured, ₹24 fee, illustrative ₹4.32 fee tax, ₹1,171.68 received. All journal amounts below are paise.

| Trigger and unique business key | Debits | Credits |
|---|---|---|
| Capture / attempt | Gateway receivable 120000 | Sales revenue 120000 |
| Expected charges / movement | Processing expense 2400, fee tax expense 432 | Gateway receivable 2832 |
| Bank credit / bank transaction | Bank 117168 | Unallocated bank receipts 117168 |
| Matched payout / allocation | Unallocated bank receipts 117168 | Gateway receivable 117168 |
| Later ₹100 confirmed refund / refund ID | Sales returns 10000 | Gateway receivable 10000 |

Before the refund both clearing balances are zero. The later refund reduces a future payout. Apply the same signed refund line whether it arrives before or after the first payout. A negative allocation reverses the direction of the matched allocation row. Default fees are nonrefundable. A provider fee reversal needs its own supported movement or review. A failed refund creates no financial posting. Corrections use linked compensating journals with reason and authorization.

**Controls.** Ledger transaction inserts a unique business key, header and at least two postings. A deferred database constraint checks the entire journal at commit, including empty headers, currency and equality of totals. Revoke mutation rights on posted history, prevent adding lines to sealed entries, separate migration and writer roles. Insert the consumer receipt and confirmation outbox in the same commit. A repeated business key with a different journal fingerprint triggers review. Test both balanced-but-wrong and unbalanced journals. Compare source movement counts and amounts against journals, bank credits against receipt journals and outstanding balances against open items daily.

## 5. Data model

Logical schema for migration design. Default identifiers are UUIDs. Each mutable aggregate has version, created_at and updated_at. All instants are UTC timestamptz. Store the business date separately in Asia/Kolkata. U means a unique constraint. References within a database use foreign keys. External IDs are logical links checked through contracts and periodic controls.

| Database | Relations and key attributes |
|---|---|
| payments_db | orders(id, merchant_id, order_ref, amount, currency, status), U(merchant_id, order_ref). One order → many attempts(id, order_id, gateway, request_ref U, provider_id, status, fee_policy_id, expected_fee, expected_tax, next_check_at, review_reason), U(gateway, provider_id). Partial unique index on order_id for CREATED, PENDING or CAPTURED. |
| payments_db | refunds(id, attempt_id, merchant_ref, amount, status, provider_ref, next_check_at), U(attempt_id, merchant_ref), U(gateway, provider_ref) with gateway stored on refund. state_history(entity_type, entity_id, version, from_state, to_state, evidence_id, occurred_at), U(entity_type, entity_id, version). fee_policies(id, gateway, effective_from, rates, rounding, terms). |
| intake_db | receipts(id, gateway, provider_event_id, raw_bytes, payload_hash, key_id, received_at, normalized, signature_time), U(gateway, provider_event_id). delivery_conflicts(receipt_id, observed_hash, observed_at, reason). Store permitted headers only. |
| ledger_db | accounts(id, code, gateway_scope, type, currency), U(code, gateway_scope, currency) using explicit global scope. journals(id, business_key U, fingerprint, kind, source_id, payment_id, reversal_of, effective_at, recorded_at, sealed). postings(journal_id, line_no, account_id, side, amount), U(journal_id, line_no). One account → many lines. |
| recon_db | expected_movements(id, attempt_id, gateway, provider_ref, kind, signed_gross, fee, tax, due_date, policy_version, source_version, journal_status), U(gateway, kind, provider_ref). journal_facts(business_key U, journal_id, totals, recorded_at). |
| recon_db | imports(id, source, scope, external_ref, revision, hash, original_bytes, parser_version, status, supersedes), U(source, scope, hash), U(source, scope, external_ref, revision). payouts(id, import_id, gateway, payout_ref, bank_ref, declared_net, business_date). payout_lines(payout_id, row_no, movement_ref, kind, gross, fee, tax, net), U(payout_id, row_no). Preserve duplicate movement references for detection. |
| recon_db | bank_transactions(id, account_ref, bank_tx_ref, transfer_ref, signed_amount, booked_at), U(account_ref, bank_tx_ref). bank_import_rows(import_id, row_no, bank_transaction_id, raw_hash). Repeated statements may overlap. |
| recon_db | runs(id, scope, cutoff, rules_version, previous_run_id, status, counts, totals). run_inputs(run_id, import_id, projection_checkpoint). results(run_id, item_key, outcome, expected, actual, reason). allocations(id, movement_id U, payout_id, row_no, bank_transaction_id, signed_net, journal_key U, status), U(payout_id, row_no). payout_matches(gateway, payout_ref, bank_transaction_id U, status), U(gateway, payout_ref). |
| recon_db | cases(id, stable_issue_key U, type, status, movement_id nullable, expected, observed, difference, owner). case_events(case_id, run_id, actor, action, reason, evidence_ref, at). Orphans can lack an internal payment. |
| simulator_db | scenarios(seed, virtual_time, fault_rules), provider_operations(request_ref U, provider_ref U, kind, result, amount), deliveries(event_id, attempt_no, due_at, outcome), payout_manifests, transfer_instructions and bank_bookings with independent identifiers. |
| ops_db | users, roles, user_roles, sessions(token_hash, expires_at), audit_events(actor, action, target, reason, request_id, result, at), failed_deliveries(consumer, event_id, topic, partition, offset, error, payload_ref, status), replay_requests(id, failure_id, actor, reason, result). |

**Per-owner infrastructure tables.** Command handlers use idempotency(scope, key, request_hash, response_code, response_body, resource_id, expires_at), U(scope, key). Scope includes actor, operation and target. Retain responses for at least 24 hours. Permanent order, refund and posting keys outlive that window. Producers use outbox(event_id, stream, sequence, topic, key, payload, available_at, lease_until, attempts, published_at). Consumers use inbox(consumer, event_id, hash, processed_at). Workers use jobs(kind, business_key, status, next_attempt, lease_token, lease_until, attempts, last_error), U(kind, business_key). Each owner maintains its own audit trail for state-changing actions.

**Access paths.** Partial indexes for due pending attempts/refunds, runnable jobs and unpublished outbox rows. Index history by entity/version, postings by account/journal, journals by payment/time, expected items by gateway/due date/status, payout lines by provider reference, bank entries by transfer reference and cases by status/time. Cursor pagination uses time plus unique ID. Stream imports into staging, validate totals before activation, match set-wise and chunk large runs. Avoid per-line service calls. Rebuild projections from retained events or owner snapshots plus subsequent events. Never rebuild the authoritative books from the UI cache.

## 6. Event contracts and delivery

Every envelope carries eventId, type, schemaVersion, producer, aggregateType, aggregateId, sequence, occurredAt, correlationId, causationId, trace context and data. Monetary fields include currency. Keep raw files and secrets outside events. Per-aggregate sequence is monotonic within the producer's own stream. No global ordering assumption.

| Topic | Key | Producer → independent consumers | Data |
|---|---|---|---|
| reconplus.webhooks.v1 | provider + request reference | Intake → payments | Receipt ID, provider event and operation IDs, attempt or refund reference, status, amount, timestamp |
| reconplus.payments.v1 | attempt ID | Payments → ledger, recon, ops | AttemptCreated, Pending, Captured, Failed, RefundRequested, RefundSucceeded, RefundFailed. Include order, provider references and signed components where applicable. |
| reconplus.clearing.v1 | bank transaction ID | Recon → ledger | BankCreditObserved, AllocationApproved with unique business keys, amounts and evidence links |
| reconplus.ledger.v1 | journal business key | Ledger → recon, ops | JournalPosted with source, totals, account components and journal ID |
| reconplus.reconciliation.v1 | case or payout ID | Recon → ops, payments projection | CaseOpened, CaseUpdated, PayoutReconciled and movement-level progress |
| reconplus.dlq.v1 | consumer + event ID | Failing owner → ops | Source coordinates, sanitized cause, restricted original payload reference and retry history |

**Delivery protocol**

- Commit state plus outbox. Claim only the earliest unpublished item per stream using short SKIP LOCKED transactions and leases. Publish outside the transaction with broker acknowledgments, then mark published using the lease token. A crash may duplicate a message. Preserve event ID. Alert on a blocked stream and never skip financial facts silently.
- Consumers commit offsets only after durable handling, and only up to the contiguous completed offset per partition. State changes, inbox and emitted facts commit together. Store early facts durably for later processing when dependencies are missing. Use snapshot versions to prevent stale overwrites. Never discard an unseen financial movement solely because a newer snapshot exists.
- Retry transient per-message failures with jitter around 1, 4 and 16 seconds. Permanent invalid payloads go directly to quarantine. Persist failure and DLQ outbox before advancing. Block dependent work for the affected entity. Infrastructure-wide outages pause intake or consumers with bounded backoff instead of flooding the DLQ.
- Replay targets only the failed consumer through its authenticated recovery endpoint. Preserve original identity and business key, add replay ID and actor, revalidate, then use the normal handler. A completed inbox record returns already processed. Broken schemas require a supported adapter or a new linked corrective event. No arbitrary payload editing.
- Use additive schema evolution, tolerant readers and compatibility fixtures. Breaking changes require a versioned topic and migration with deduplication. Event retention must cover the longest supported replay window. Keep financial business keys permanently within the dataset.

## 7. Three-way reconciliation

The three independent inputs are internal expected movements backed by posted journals, the provider's itemized payout report, and booked bank transactions. The simulator produces the latter two from separate records. Freeze intended transfers before injecting report errors. A bank fault changes actual booking independently. Never derive the bank statement from the uploaded report.

1. **Define eligibility.** Use a half-open local business day [midnight, next midnight). Default simulated payout due next calendar day at 12:00 IST with 60 minutes of grace. No holiday logic in v1. Freeze scope, clock, input revisions, expected population and projection checkpoint for reproducibility. Track feed completeness independently. A delayed feed or consumer creates WAITING or FEED_OVERDUE, not thousands of false missing cases.
2. **Validate inputs.** Accept only documented CSV and JSON schemas. Verify source, manifest count, declared totals, currency, valid dates and reference format. Reject invalid files atomically with row errors. Identical upload returns the original import. Same reference with changed bytes requires an explicit revision. Never silently replace a posted allocation.
3. **Build expectations.** For each capture or successful refund, compare the policy-derived receivable change to confirmed ledger components. Missing journals after the lag budget create LEDGER_GAP. Mismatched books create LEDGER_MISMATCH. Either blocks allocation.
4. **Match both directions.** Join on gateway, movement kind and provider movement ID. Check duplicates before joining. Compare gross, fee, tax and net individually, even if errors cancel. Signed net = signed gross − fee − tax. Require exact paise equality. Difference = observed − expected. Missing evidence uses null. Never match by amount alone.
5. **Prove the payout.** Sum detail and compare with the declared payout. Match one booked bank credit by account, transfer reference, currency and exact net. Missing, ambiguous, extra, reversed or mismatched credits create distinct cases. Book supported real bank credits once into unallocated receipts even if detail is disputed. Never book a receipt based on the provider report alone.
6. **Allocate and confirm.** For v1, hold the entire affected payout if its detail, bank proof or required journals fail. Clean lines in that payout show LINE_MATCHED / PAYOUT_HELD. Other payouts proceed. An absent expected movement without a known payout remains outstanding independently. Insert unique allocation reservations and clearing outbox atomically. Wait for the bank journal before requesting allocations. Mark reconciled only after all allocation confirmations and a zero residual for that payout. Partial posting failures resume from saved progress.
7. **Resolve.** Assign a case, inspect evidence, attach a corrected revision or obtain missing facts, rerun and link superseded results. Require a reason for manual closure. Changes affecting posted payouts open correction review. Never repost automatically. A customer refund is a separately authorized command. No refund from a generic Resolve button.

**Scenario oracle.** Start with 100 valid captures. Drop 20 first callbacks and deliver four copies for a disjoint set of 30. Expect 90 redundant deliveries, 20 recoveries, 100 captures and 100 unique capture journals. For settlement tests, use separate payouts for fault isolation. Omit one expected movement, alter one fee and add one unknown line. This yields 98 clean expected lines, one missing, one fee difference and one additional orphan, assuming the other evidence is consistent. Count primary faults separately from dependent payout alerts. Report matched lines, cleared payments, held payouts and distinct cases separately. A second identical run must produce zero additional postings.

## 8. HTTP and live contracts

Versioned base /api/v1. UUID resources, ISO 8601 UTC timestamps, string paise, JSON unless specified. All business command POSTs require Idempotency-Key scoped to caller and operation. Provider callbacks use provider event identity. Session creation uses its own login controls. Same key and same canonical input returns the original admission response. Different input returns 409. In-flight contention receives a bounded wait then a retryable response with Retry-After. GET returns current status. Operator mutations use If-Match version checks. Lists support cursor, limit (default 25, maximum 100), time interval and documented filters.

| Caller and route | Input | Success |
|---|---|---|
| Merchant POST /payments | orderRef, gateway, amountPaise, currency | 202 paymentId, status, statusUrl, Location |
| Merchant POST /orders/{id}/attempts | gateway, prior failed attempt ID | 202 new attempt after definitive failure only |
| Merchant or ops GET /payments and /payments/{id} | status, gateway, orderRef, date, cursor | 200 list or orderId, provider references, capture, refundable amount, refunds, settlement progress, version |
| Ops GET /payments/{id}/timeline | cursor | 200 ordered observations, transitions, journal and evidence links with source timestamps |
| Authorized merchant or finance POST /payments/{id}/refunds | refundRef, amountPaise, reason | 202 refundId, status, statusUrl |
| Merchant or ops GET /refunds/{id} | — | 200 status, amount, provider reference, history |
| Provider POST /webhooks/{gateway} | raw signed provider envelope | 200 receiptId after commit, including identical retries |
| Finance GET /ledger/accounts, /ledger/trial-balance, /ledger/journals | asOf, account, paymentId, cursor | 200 account balances, debit/credit totals and drift, or journals with lines |
| Finance POST /imports | multipart file, kind, source, externalRef, revision, businessDate | 202 importId, hash, status |
| Finance GET /imports/{id} | — | 200 validation progress, errors and normalized totals |
| Finance POST /reconciliation/runs | gateway, businessDate, providerImportIds, bankImportIds, priorRunId optional | 202 runId and statusUrl |
| Ops GET /reconciliation/runs, /reconciliation/runs/{id}, /payouts/{id} | scope, cursor | 200 input versions, match totals, residual, proof and allocation states |
| Ops GET /exceptions and /exceptions/{id} | type, status, runId, owner | 200 case data and history |
| Operator POST /exceptions/{id}/actions | assign, investigate, resolve, reopen or acceptRisk, reason, evidenceIds | 200 new version. Restrict risk acceptance to finance. |
| Ops GET /overview and /failures | interval, group, status | 200 metrics with freshness or sanitized failure page |
| Admin POST /failures/{id}/replays | reason, expected consumer | 202 replayId, target and audit reference |
| Demo admin POST /chaos/scenarios, /chaos/bursts, /chaos/payouts, /chaos/clock | seed, bounded fault settings, count, scenarioId or virtual time | 202 jobId. Separate report and bank artifacts. |
| Ops GET /jobs/{id} | — | 200 progress, result links or failure reason |
| Browser POST /sessions, GET /sessions/current, DELETE /sessions/current | login credentials or session cookie | Login sets cookie. Current returns role and CSRF token. Logout revokes session. |

**Example contract documents** (illustrative data, abbreviated IDs)

~~~json
{"orderRef":"ORD-1042","gateway":"MOCK_RAZORPAY","amountPaise":"120000","currency":"INR"}
~~~
~~~json
{"paymentId":"pay-42","status":"CREATED","statusUrl":"/api/v1/payments/pay-42"}
~~~
~~~json
{"type":"urn:reconplus:key-conflict","title":"Key already used with different input","status":409,"code":"IDEMPOTENCY_CONFLICT","requestId":"req-7","retryable":false}
~~~

Errors use application/problem+json. Return 400 malformed, 401 invalid credentials/signature, 403 forbidden, 404 absent or out-of-scope resource, 409 intent/state conflict, 412 stale version, 413 oversize, 422 semantic validation, 429 throttled and 503 unavailable. Never expose stack traces. Asynchronous errors appear on the job resource. Publish OpenAPI with examples and contract tests before implementing each route.

**Internal provider contract.** POST /internal/v1/charges and /refunds accept requestRef, merchant order reference, amount, currency and original provider charge for refunds. GET /internal/v1/operations/{requestRef} returns provider ID, operation status, accepted amount and observedAt. A missing result after timeout is inconclusive until the simulator guarantees lookup consistency. Simulated callbacks carry eventId, requestRef, providerId, kind, amountPaise, currency and occurredAt. Sign timestamp plus delimiter plus exact bytes with HMAC-SHA256, include key ID, verify fixed-length digest safely and enforce five-minute delivery freshness. Delayed retries are newly signed with the same event ID. Real provider adapters need their own signature, lookup and retry rules.

**File fields.** A payout manifest supplies gateway, payoutRef, transferRef, businessDate, currency, count and netPaise. Each line supplies movementRef, kind, grossPaise, feePaise, taxPaise and netPaise. Bank rows supply accountRef, bankTxRef, transferRef, bookedAt, currency and signedAmountPaise. Keep source-specific parsers separate. CSV uses explicit columns and UTF-8. Set initial limits of 10 MiB and 50,000 rows per file, reject compressed files and invalid encodings.

**Live events.** Send only authorized hints such as payment.changed, case.changed, run.progress and failure.created with entity ID, version and time. Batch invalidations, discard stale versions, show disconnected state and refetch after reconnect. Poll while disconnected. No business commands over sockets.

## 9. Frontend design

Build an investigation workflow with a persistent environment banner, gateway/date filters, freshness indicator and drill-down links. Default landing page answers what needs attention today.

| Route | Main content and actions |
|---|---|
| /overview | Captured gross, net expected, bank received, outstanding, unexplained difference, trial balance, pending age, recoveries and duplicate counts. Each metric links to its filtered rows. |
| /payments and /payments/:id | Search order/provider ID, filter independent states, timeline, evidence drawer, refund history, journal and payout links. Refund preview shows eligible amount and requires confirmation. |
| /ledger | As-of trial balance, account activity, journal drawer with debit/credit totals and business keys. Show completeness checks alongside balance. |
| /reconciliation | Upload and validation, run history, payout breakdown, side-by-side expected/provider/bank values and held reasons. |
| /exceptions/:id and /exceptions | Queue, discrepancy breakdown, ownership, notes, evidence, rerun and resolution history. |
| /failures | Sanitized payload summary, cause, retry history, replay confirmation and status. |
| /chaos | Admin-only seeded presets, burst progress, virtual clock, separate provider and bank fault controls, reset fault settings without deleting transactions. |

Reusable components include Money, StatusBadge, EvidenceTable, Timeline, JournalDrawer, QueryFilters, ImportPreview, CommandConfirm and LiveStatus. Preserve filters in the URL. TanStack Query owns remote state and pagination. Forms and transient panels use local state. No optimistic financial success. Retain a command key across network retries. Render exact Indian currency formatting from integer strings. Use keyboard-accessible tables and dialogs, focus restoration, text labels alongside color, mobile detail views and explicit loading, stale, unavailable, empty and permission states. Partial dashboard failures must never render as zero.

## 10. Repository layout

Proposed only. Keep migrations, tests, workers and policy fixtures with their owner.

~~~text
ReconPlus/
  apps/
    payments/          webhook-intake/       ledger/
    reconciliation/    chaos-gateway/        ops-api/
    console/
  packages/
    contracts/         money/                messaging/
    observability/     test-fixtures/
  infra/
    postgres/          redpanda/             monitoring/
  tests/
    contracts/         integration/          scenarios/
    browser/           load/
  docs/
    architecture/      decisions/            runbooks/
  compose.yaml         package.json          package-lock.json
  .env.example         README.md
~~~

Each backend uses src/domain, src/application, src/adapters, src/http, src/workers, migrations and tests. Domain logic has no Express, SQL or broker imports. Shared packages hold transport infrastructure and value types only. Do not share persistence models or import another service's internals. Console uses app, features, components, api and test directories. Keep provider-specific fixtures independent of expected accounting answers so the tests can catch shared mistakes.

## 11. Security, operations and capacity

**Trust boundaries**

- Merchant API uses scoped bearer credentials stored as hashes. Derive merchant identity from the credential. Operators use individual local accounts with Argon2id password hashes, revocable opaque server-side sessions, HttpOnly SameSite cookies, CSRF tokens, origin checks, login throttling and idle and absolute timeouts. Use Secure cookies under HTTPS. Limit any HTTP development exception to loopback. No default shared password.
- Viewer reads scoped records. Operator imports, reruns and manages ordinary cases. Finance authorizes refunds and risk acceptance. Administrator controls replay and sandbox faults. Permissions are explicit and independently assignable. Check each object and action server-side including socket subscriptions. Separate roles for database migrations, application access and read-only diagnostics.
- Authenticate service calls using per-service credentials and audience restrictions. Use private networking, TLS outside local development, topic ACLs and separate signing keys per provider. Support rotation with overlapping key IDs. Disable simulator endpoints outside the demo profile. Restrict callback destinations to configured internal services.
- Limit body sizes, job counts, concurrency and requests per identity. Validate inputs and allowlist sort fields. Parameterize SQL. Never log bearer tokens, cookies, raw sensitive data or signed payloads. Sanitize spreadsheet exports. Audit privileged actions at admission and completion, including denials. Preserve correlation IDs across services.
- Retention defaults for synthetic demos are 30 days for raw files and receipts, 7 days for broker history, and dataset lifetime for normalized evidence, hashes, audit and financial keys. Retain unresolved evidence and failed payloads until reviewed. Preserve deduplication tombstones independently of raw body deletion. Document backup access and deletion before any real-data use.

**Recovery and scale**

Use bounded connection pools with a documented aggregate connection budget, short lock timeouts, lease expiry and fencing for workers. Default sweep interval 15 seconds for pending operations older than 60 seconds. Back off by provider, respect throttling, escalate unresolved operations after 15 minutes and keep checking at reduced frequency. Use an injectable clock for tests. Scale HTTP replicas by request latency, consumers by lag up to partition count and import workers by queue age. Start with three partitions for core streams and measure skew. Plan migration before repartitioning keyed streams. Apply backpressure on saturated storage or queues. Preserve capacity for callback writes during bursts.

Expose liveness, readiness and private metrics per process. Readiness follows required dependencies for each endpoint. A working durable intake can accept during broker downtime up to a configured backlog limit. On shutdown stop claiming work, drain in-flight transactions and release leases safely. Use structured logs and trace context from API through outbox, consumer and journal. Never use payment IDs as metric labels.

| Signal | Initial response |
|---|---|
| Any journal imbalance, duplicate economic posting or unsupported allocation | Stop affected writer, preserve evidence, run controls and investigate before resuming. |
| Oldest unpublished event or consumer lag age over 60s | Check broker, leases and poison messages. Compare outstanding counts before and after recovery. |
| Pending beyond 15 minutes or ledger gap beyond 5 minutes | Check provider truth or missing event chain. Reprocess only through the owning service. |
| Missing feed after grace, unallocated bank balance or new DLQ item | Open actionable case with source and age. Assign owner. Never force a green status. |

Use backed-up database snapshots plus retained events for local recovery exercises. Restore into an isolated environment, pause outbound commands, verify provider operations by stable references, compare checkpoints, replay missing projections, run financial controls and only then resume. Named volumes are not backups. Before production require tested point-in-time recovery, replicated storage and broker topology, agreed recovery time and data loss objectives, independent security and accounting review, credential management, monitored on-call ownership, provider-specific contracts and regulatory assessment. No production readiness claim follows from the local demo.

## 12. Verification strategy

Use deterministic seeds, a controllable clock and explicit expected outcomes. Run concurrency tests against real PostgreSQL and delivery tests against Redpanda. Mocks are for isolated adapter tests. Each phase adds executable acceptance scenarios before the next phase depends on it.

| Area | Required tests | Pass condition |
|---|---|---|
| Money and states | Property tests for rounding boundaries, large integer strings, invalid values, random event permutations and fee policy changes | Exact values, no illegal regression or rounding drift |
| Payments | 100 concurrent identical requests, changed input, different keys for one order, gateway commit followed by lost response, callback before response | One active attempt and one provider charge, stable replay or explicit conflict |
| Intake | Altered bytes, invalid signature, old delivery, rotated key, repeated ID with changed payload, crash after commit before HTTP response | No unauthorized event, one accepted receipt, conflicts visible |
| Broker and jobs | Kill relay after publish, worker lease expiry, consumer crash after SQL commit, broker restart, rebalance and malformed schemas | No lost acknowledged work, no duplicate effect, healthy entities continue |
| Ledger | Force imbalanced, empty and mutable journals through SQL. Replay same event and separate IDs for same movement. Omit a balanced journal entirely. | Database rejects invalid writes. Completeness controls detect omissions. |
| Refunds | Two simultaneous ₹700 refunds on ₹1,200, partial plus full overrun, definitive failure, lost callback and post-payout refund | Reserved plus successful total stays bounded. Exactly one journal per success. |
| Reconciliation | Clean, one-paisa error, offsetting component errors, duplicate rows, orphan, missing line, bank shortfall, missing feed, overlapping statements, early bank arrival, delayed ledger, rerun and revision | Exact discrepancy and case scope. No false clearance or repeated bank posting. |
| UI and permissions | Viewer attempts direct mutation, expired session, stale version, forged role, socket disconnect, double-click, keyboard-only investigation | Server denies unauthorized changes. Reconnect restores truth. All sensitive actions have audit evidence. |
| Recovery | Restore snapshots, restart each service mid-operation, replay target consumer twice, simulate unavailable provider | Outstanding work converges or remains explicitly reviewable with no second charge. |
| Full demo | 100-payment oracle from section 7, then separate bank-only mismatch and clean correction | Traceable evidence, expected counts, zero unintended economic effects and unchanged totals on rerun |

**Load evaluation.** Record CPU, RAM, Docker limits, image versions, partition count and seed. Start with smoke, then 25 new payment requests/second for 10 minutes, a 100-request burst, duplicate flood, 10,000-line import and 30-minute soak. Measure accepted versus completed throughput, p50/p95/p99, error rate, oldest pending age, queue drain, memory and database locks. Initial local targets are payment admission p95 under 300 ms, webhook acknowledgment p95 under 200 ms, normal capture-to-journal p95 under 5 seconds, and dropped callback recovery within 90 seconds under healthy dependencies. Exclude deliberate outages from latency scoring and report them separately. No duplicate capture, missing acknowledged receipt or unexplained ledger discrepancy is acceptable at any load. Compare source counts and balances after draining. Publish actual results including failures.

**CI gates.** Every change runs formatting, lint, type checks, unit properties, contract compatibility, migration smoke and owner integration tests. Run the complete scenario suite and browser journey before merging a phase. Run longer load and restore drills on stable builds. Preserve traces and seeds for failures. Use additive migrations, backfill, verify, then remove obsolete fields in a later release.

## 13. Dependency-ordered roadmap

Each phase ends with a demonstrable result and recorded evidence. No implementation is included in this design step.

| Phase | Depends on | Work in order | Exit gate |
|---|---|---|---|
| 0 · Design review | Both drafts | Confirm scope, accounting example, fault oracle, evidence contracts, roles and deviations from the drafts. | Agreed baseline and named deferred items. Current document is the proposal. |
| 1 · Foundation | 0 | Validate container/client compatibility and machine budget. Pin versions. Create workspaces, Compose, migrations, owner credentials, health checks, contracts, clock and CI. | Clean boot, owner isolation, database migration, durable broker round trip and restart verified. |
| 2 · Safe checkout | 1 | Implement one provider, durable simulator lookup, orders, request deduplication, dispatch and idempotent recovery. | Concurrent requests and lost provider responses produce one operation. |
| 3 · Reliable capture | 2 | Add signed intake, outbox/inbox, transition history, status sweeper, DLQ, second provider and seeded delivery faults. | Duplicate, dropped, delayed and reordered callbacks converge through the same handler. |
| 4 · Accounting and refunds | 3 | Establish chart of accounts, posting constraints, capture and fee rules, trial balance, completeness checks, refund reservations and reversal flows. | Worked example and concurrent refund tests pass under replay. |
| 5 · Reconciliation | 4 | Build independent reports and bank bookings, staged import, projections, cutoff logic, matcher, receipt and allocation journals, cases and reruns. | Clean payout clears. Bank-only fault holds. Corrected evidence closes exactly once. |
| 6 · Operations console | 3–5 | Add protected ops API, audit, query composition, React investigation views, live refresh, privileged replay and scenario controls. | Full role-based demo works without terminal commands. No simulator control exposed outside demo. |
| 7 · Hardening and evidence | 6 | Run chaos, security, load, recovery and clean-machine tests. Tune measured bottlenecks. Finish diagrams, runbooks, benchmark report and guided demo. | One documented Compose startup from a fresh checkout, repeatable demo, measured results and explicit limitations. |

Define contracts and test fixtures before each feature. Build UI mock flows after contract review if useful, but verify with real services before acceptance. Avoid adding infrastructure until a measured constraint justifies it.

### Decisions to preserve during implementation

- Use ReconPlus everywhere, including package scope, topics and documentation.
- Keep simulated provider and bank evidence separate. A payout report alone never proves receipt.
- Keep one owner for each money-changing decision. Never retry an uncertain charge under a new reference.
- Default to full-payout holds on inconsistent evidence. This trades slower clearance for a simpler, auditable first release.
- Keep deployment local and synthetic. A move to real money, additional currencies or a marketplace changes accounting and trust boundaries and requires a new decision record.

## 14. Technical references

These references inform the choices above. Simulator timings, fee rates, roles, thresholds and matching policy are project decisions.

- Runtime and database release baselines follow the [Node.js release table](https://nodejs.org/en/about/previous-releases) and [PostgreSQL version policy](https://www.postgresql.org/support/versioning/). The worker design uses PostgreSQL's [locking clause documentation](https://www.postgresql.org/docs/current/sql-select.html#SQL-FOR-UPDATE-SHARE).
- Broker client selection follows [Redpanda client compatibility](https://docs.redpanda.com/current/develop/kafka-clients/) and [Confluent JavaScript client installation guidance](https://docs.confluent.io/kafka-clients/javascript/current/overview.html). The delivery design follows [AWS transactional outbox guidance](https://docs.aws.amazon.com/prescriptive-guidance/latest/cloud-design-patterns/transactional-outbox.html).
- Provider behavior is informed by [Stripe webhook delivery and signature guidance](https://docs.stripe.com/webhooks) and [idempotent request handling](https://docs.stripe.com/api/idempotent_requests). The two mock providers use a deliberately simplified common interface.
- The separation of payout details and bank receipt follows the distinction in [Stripe payout reconciliation reporting](https://docs.stripe.com/reports/payout-reconciliation).
- Access controls draw on the OWASP [authorization](https://cheatsheetseries.owasp.org/cheatsheets/Authorization_Cheat_Sheet.html) and [session management](https://cheatsheetseries.owasp.org/cheatsheets/Session_Management_Cheat_Sheet.html) guidance.
