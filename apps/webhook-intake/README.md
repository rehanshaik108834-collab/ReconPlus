# Signed webhook intake

Run `npm run webhooks:up` from the repository root with Docker Desktop running.
Check health with `docker compose --profile demo ps`. The receiver listens at
`http://webhook-intake:4002` on the private Compose network. Keep this synthetic
demo on a trusted machine. The single local broker uses plaintext and the
payment consumer trusts producers on that network.

## Provider contract

POST uncompressed JSON to `/api/v1/webhooks/{gateway}`. The body is limited
to 16 KiB. See the [OpenAPI definition](src/http.js) and
[callback schema](../../packages/contracts/webhooks.js).

| Header      | Value                                                                                                    |
| ----------- | -------------------------------------------------------------------------------------------------------- |
| x-key-id    | gateway_upi for MOCK_RAZORPAY or gateway_card for MOCK_STRIPE                                            |
| x-timestamp | Unix seconds within five minutes of the receiver's clock                                                 |
| x-signature | Lowercase hex HMAC-SHA256 of the timestamp, a dot and the original body bytes, using the hex-decoded key |

Re-sign each retry with a fresh timestamp and preserve the bytes and event ID.
The service verifies the signature before decoding UTF-8 and checking the
gateway, payment reference, operation ID, event ID, status, paise amount,
INR currency and observation time. The signed delivery time is independent
of the simulator's adjustable event clock.

Refund callbacks use REFUND_SUCCEEDED, REFUND_FAILED or REFUND_PENDING.
They require chargeProviderId for the original capture. Their requestRef
is the refund UUID and providerId identifies the refund operation. Charge
and refund schemas reject each other's fields. Both use the same signature,
deduplication and durable receipt path.

| HTTP          | Meaning                                                                                                                                                  |
| ------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 200           | The response contains receiptId. The receipt and outbox entry have committed. An identical retry returns the same ID and increments the duplicate count. |
| 400, 413, 422 | Malformed request, size limit exceeded or invalid payload                                                                                                |
| 401           | Invalid signature, key, route credentials or timestamp                                                                                                   |
| 409           | Same gateway and event ID with different bytes. The new hash is recorded in app.delivery_conflicts and the original stays intact.                        |
| 503           | Storage unavailable or commit uncertain. Retry with the same event ID.                                                                                   |

## Following a payment

1. Intake stores the raw bytes, SHA-256 hash, key ID, timestamps and normalized
   fields in intake_db. It can acknowledge a receipt while Redpanda is offline.
2. The intake worker publishes WebhookVerified to `reconplus.webhooks.v1`,
   keyed by gateway and request reference. The receipt ID is the event ID.
3. The payment worker records the inbox entry and decision in payments_db.
   It locks the dispatch job and attempt in order. It checks the gateway,
   amount, currency and provider ID before applying a terminal transition.
   The first valid confirmation can bind the provider ID before the HTTP
   response. An earlier PENDING observation cannot reopen a finished payment.
4. An applied transition updates the version, history, order and payment
   outbox in the same transaction. The worker commits the consumer offset
   after persistence. It publishes payment events to `reconplus.payments.v1`
   keyed by payment ID. Captured links to its receipt through causationId.

Inspect `app.receipt_replays` in intake_db and `app.gateway_observations` in
payments_db for duplicate counts and decisions. An unknown reference is
recorded without creating a payment. Conflicts flag the attempt for review.
For conflicting terminal outcomes the worker also attempts a provider lookup
and logs the result without changing the terminal state.

## Verification and limits

`npm run webhooks:test` creates and removes its own Compose project and volumes.
It exercises real HTTP, PostgreSQL and Redpanda, including lost acknowledgments,
duplicate deliveries, conflicting outcomes and infrastructure outages.
Its crash injection is mounted only by the disposable test stack.

The demo keeps raw synthetic receipts for the lifetime of its database volume.
The payment service checks pending charges independently. See
[payment recovery](../payments/RECOVERY.md) for polling and failed-message replay.
