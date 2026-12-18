# Payment recovery

Start the local synthetic demo with `npm run payments:up`. The payments process
runs the dispatcher and status sweeper. The payment-events process consumes
verified callbacks and publishes the payment and dead-letter outboxes.

## When a confirmation goes missing

The dispatcher preserves the request reference and looks up the provider
before resubmitting an ambiguous charge. Only a lookup miss allows a retry
with the same key. After the initial attempt plus three failed dispatch
attempts, automated recovery uses GET requests only.

A payment becomes eligible 60 seconds after entering PENDING. The sweeper
checks up to 100 due jobs per pass and waits 15 seconds between passes.
Each claim has an expiring lease. External requests run outside transactions.
A worker must still own the lease before it can apply a lookup. The payment
handler checks the provider, reference, order, amount, currency and operation
identity. Polling and signed callbacks share the transition rules. The capture's
causationId points to the receipt or the lookup history row.

| Observation                                  | Action                                                                                                              |
| -------------------------------------------- | ------------------------------------------------------------------------------------------------------------------- |
| Confirmed capture or decline                 | Commit the outcome, history, payment event and lookup evidence together.                                            |
| Timeout, unavailable provider or lookup miss | Leave the payment PENDING. Inspect app.lookup_history and the next poll time in app.dispatch_jobs.                  |
| Provider throttles requests                  | Pause that gateway across workers. Honor Retry-After in seconds or HTTP date format, capped at one day in the demo. |
| Unresolved for 15 minutes                    | Flag RECOVERY_OVERDUE and reduce checks to every five minutes or later if throttled.                                |
| Conflicting provider evidence                | Flag PROVIDER_CONFLICT. Investigate the original operation before allowing further charges.                         |

A payment with a quarantined delivery waits for its earlier evidence. The
sweeper cannot bypass this hold. Merchant payment detail exposes reviewReason.
The private recovery records are stored in payments_db.

## When a message fails

The consumer validates the original bytes, receipt identity and routing key.
A malformed payload, changed event identity or invalid route goes directly to
quarantine. Lock contention, deadlocks and serialization failures receive up to
three retries with jitter around 1, 4 and 16 seconds. The source coordinates,
attempts and due time survive process failure. A database or broker outage
leaves uncommitted work available for redelivery after reconnection.

Quarantine writes app.failed_deliveries and a dedicated outbox event in a
single transaction before committing the consumer offset. The original key
and body stay with the payment service. The reconplus.dlq.v1 topic carries a
failure ID, restricted payload reference, consumer, source coordinates,
sanitized cause and retry history. Later events for the same payment are
held with DEPENDENCY_BLOCKED. Other payments can proceed.

## Inspect and replay a single delivery

Use the failureId on reconplus.dlq.v1. The following routes are private to
`http://payments:4001` on the Compose network. Authenticate with the dedicated
Bearer token in the ignored .secrets/recovery_token file. Keep the token out of
logs. Merchant credentials cannot replay events. The private token maps to
the service actor payments-recovery. For individual accountability use the
[operations console](../console/README.md#live-operations-walkthrough) as
an administrator. The operations API records the signed-in user and reason
and delegates the replay to the event owner.

1. GET `/internal/v1/failures/{id}` for sanitized details. Keep the ETag
   response header. Wait for automatic retries to finish.
2. Check the original cause. Resolve earlier failures for that payment first.
   A broken schema needs a compatible reader or a separately reviewed correction.
3. POST `/internal/v1/failures/{id}/replays` with If-Match set to that ETag,
   a unique Idempotency-Key, Content-Type application/json and a reason.

```json
{
  "reason": "Database contention cleared, verify the original confirmation",
  "expectedConsumer": "payments.webhooks.v1"
}
```

HTTP 202 returns replayId, target and result. Inspect the result before
closing the investigation. APPLIED means a transition committed. ALREADY_APPLIED
and ALREADY_PROCESSED mean the existing effect was preserved. A rejected
payload or blocked dependency stays quarantined. A domain dispute can finish
message handling while still requiring payment review.

After a lost response, reuse the original key and reason. Changed input on
that key returns 409. A stale status returns 412 for a new command. Unknown
failures return 404. Unsupported targets and payload edits return 422.
The replay reads the original stored bytes and invokes only the owning
consumer. The decision and app.replay_requests audit row commit together.

## Verify locally

Run `npm run recovery:test`. The test uses disposable Docker volumes, a
test-only database trigger and a gateway proxy. It interrupts the consumer
during retry, exercises concurrent replay and checks the payment, inbox,
outbox, audit, receipt and provider counts. It advances the eligibility
clock for selected edge cases and runs the 100-payment scenario on real time.
The 90-second recovery target is measured from PENDING in the local demo.
