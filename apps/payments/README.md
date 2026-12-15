# Payment API

Run `npm run payments:up` from the repository root to start the private demo
API, simulator, webhook intake, workers, PostgreSQL and Redpanda. The internal address is http://payments:4001.
The API has no published host port. Run `npm run payments:test` for an isolated
walkthrough with a test-only proxy that can lose requests or responses.
It kills and restarts only the disposable test payment container. It removes
the temporary stack after the checks.

## Merchant contract

See [OpenAPI and validators](src/contracts.js). Send the generated local
`.secrets/merchant_token` as a Bearer credential. Only its SHA-256 digest is
registered in payments_db. No endpoint accepts merchant identity in the body.
Use synthetic order references. Do not send card or bank details.

| Method and route                       | Request                                                                                   | Successful response                                                                                |
| -------------------------------------- | ----------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------- |
| POST /api/v1/payments                  | JSON checkout below, Idempotency-Key header                                               | 202 with paymentId, orderId, status CREATED, statusUrl and Location                                |
| GET /api/v1/payments/{paymentId}       | UUID from admission                                                                       | 200 with current status, provider reference, review reason, version and ordered transition history |
| GET /api/v1/payments                   | Optional gateway, orderRef, status, UTC from inclusive, to exclusive, cursor, limit 1–100 | 200 with items newest first and nextCursor, default 25 per page                                    |
| POST /api/v1/orders/{orderId}/attempts | gateway and priorPaymentId, new Idempotency-Key                                           | 202 only if the referenced attempt is the latest confirmed failure                                 |

```json
{
  "orderRef": "DEMO-42",
  "amountPaise": "120000",
  "currency": "INR",
  "gateway": "MOCK_RAZORPAY"
}
```

Choose MOCK_RAZORPAY for UPI or MOCK_STRIPE for cards. The amount is a
positive decimal integer string in paise. Both demo fee policies snapshot
a 2% fee and an illustrative 18% tax on the fee, rounded half up per line.

Use a unique printable ASCII key of 1–128 non-space characters per intent.
Same merchant, operation, target, key and normalized body replay the original
202 even after the state changes. Changed input or a new checkout key for an
existing order returns 409. Reuse the original key after a lost admission
response. Admission records persist for the dataset lifetime in this demo.
Invalid credentials return 401. Missing keys return 400. Invalid fields return 422. Unknown or inaccessible payments return 404.

## Refunds

Send a merchant-authenticated POST to `/api/v1/payments/{paymentId}/refunds`
with a new Idempotency-Key and a synthetic reason. For example, to return ₹100
of a ₹1,200 capture, send the following JSON.

```json
{
  "refundRef": "RETURN-42",
  "amountPaise": "10000",
  "reason": "Returned item"
}
```

HTTP 202 returns refundId, status REQUESTED and a statusUrl, also supplied in
Location. GET `/api/v1/refunds/{refundId}` with the same merchant credential for
the amount, reason, gateway, provider reference, review reason and history.
Payment detail includes refundablePaise and refund summaries. The order stays
PAID and its attempt stays CAPTURED, even after a full refund.

Use the order reference character rules for refundRef, unique per payment.
Use a positive integer string in paise and a trimmed reason of 1–256 characters
without control characters. Keep sensitive data out of reasons. The reason
stays with the merchant record and is excluded from gateway calls and events.
Retry an uncertain admission with the same key and body to replay the original 202. HTTP 409 covers changed intent, a reused refundRef with another key,
an ineligible capture or insufficient available funds. Cross-merchant IDs
return 404.

Admission locks the capture and reserves the amount together with history
and the outbox event. REQUESTED, PENDING and SUCCEEDED all consume capacity.
Only a verified FAILED result releases the reservation. A leased worker records
PENDING before sending the refund UUID as the durable provider request key.
It checks the original charge, provider, currency, amount and operation ID.
A successful POST waits for signed confirmation or a lookup after 60 seconds.
If transport fails, each retry starts with lookup. Only a missing operation
allows another POST with the original reference. After four dispatch attempts
the worker performs read-only checks. An unresolved outcome escalates after
15 minutes. Contradictory evidence sets PROVIDER_CONFLICT and blocks further
refunds pending investigation.

RefundRequested, RefundPending, RefundSucceeded and RefundFailed follow the
capture on its payment stream. Only RefundSucceeded carries a negative
signedGrossPaise and creates a [compensating journal](../ledger/README.md).
Run `npm run refunds:test` for the disposable two-provider walkthrough.

## Reliability and phase boundaries

Admission stores the order, attempt, fee snapshot, dispatch job, state
history, response and outbox event in one database transaction. The worker
records PENDING before making the HTTP call outside that transaction.
A failed call leaves OUTCOME_UNKNOWN. A subsequent worker first looks up the
same UUID. Only a lookup miss permits another POST with that same UUID as
provider key. A conflicting result blocks dispatch for review. A verified
provider decline records FAILED and permits explicit retry. Conflicting
evidence on a declined attempt blocks a fresh retry with HTTP 409.

A successful gateway response alone leaves the attempt PENDING.
The [webhook flow](../webhook-intake/README.md) can confirm it before or
after the response. A capture updates the order to PAID and publishes a
Captured event through the payment outbox. Check reviewReason and history
on the payment detail route for conflicting evidence. No real funds move.

When a confirmation is missing, the payment service checks the provider by
reference. See [payment recovery](RECOVERY.md) for timing, quarantine rules
and the private, audited replay API.
