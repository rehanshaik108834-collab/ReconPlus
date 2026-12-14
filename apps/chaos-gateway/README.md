# Chaos Gateway

This private demo service simulates INR charges and refunds for two
providers. It accepts synthetic references only. No payment instruments or live
network credentials are required.

## Running and verifying

From the repository root with Docker Desktop running, use `npm run gateway:up`
to start the simulator and its PostgreSQL dependency. Use
`docker compose --profile demo ps` to check health. The service listens on
`http://chaos-gateway:4005` inside Compose, with no host port. Use
`npm run infra:down` to stop the stack and retain local data.

Use `npm run gateway:test` to run the complete isolated demo. It creates its
own PostgreSQL volume, starts a test-only HTTP receiver, runs concurrent
requests, restarts the gateway, checks callbacks and removes the temporary
project. Run `npm run webhooks:up` for the full payment flow. Without a
receiver, charge lookup works and undelivered callbacks eventually exhaust
their retries.

## Contracts

The [OpenAPI object and schemas](src/contracts.js) describe the wire format.
Send application/json, a Bearer token and an Idempotency-Key on each POST.
GET requests require the same route-specific token except health probes.
Keep the generated secrets private.

| Route                                    | Token file     | Behavior                                                                    |
| ---------------------------------------- | -------------- | --------------------------------------------------------------------------- |
| POST /internal/v1/charges                | gateway_client | 200 with a persisted outcome. Use the lowercase requestRef UUID as the key. |
| POST /internal/v1/refunds                | gateway_client | 200 with the persisted refund outcome and original chargeProviderId.        |
| GET /internal/v1/operations/{requestRef} | gateway_client | 200 with the original outcome or 404 if unknown.                            |
| POST /api/v1/chaos/scenarios             | gateway_admin  | 202 with a completed command ID and an immutable scenario ID.               |
| POST /api/v1/chaos/clock                 | gateway_admin  | 202 with the resulting delay offset for that scenario.                      |

Refunds use the charge request fields below with a fresh requestRef and the
captured operation's providerId in chargeProviderId. Keep the order, gateway
and currency unchanged. Set the Idempotency-Key to the refund requestRef.
The simulator serializes refunds against the same charge and independently
rejects an overrun or mismatched charge with 409. A FAILED refund does not
reduce the available amount. Lookup and retry return the same outcome.

Example charge body

```json
{
  "requestRef": "ba2193ad-3c63-4fe7-b452-1b37c244fcdc",
  "orderRef": "demo-001",
  "gateway": "MOCK_RAZORPAY",
  "amountPaise": "120000",
  "currency": "INR"
}
```

MOCK_RAZORPAY uses UPI and a pay_ identifier. MOCK_STRIPE uses CARD and a pi_
identifier. Each successful API response includes the method, providerId,
observedAt and status CAPTURED or FAILED. A provider decline is a valid result.
Retry the same reference after an ambiguous response. Changed intent returns 409. A new UUID is a new attempt, even with the same merchant order reference.
Order-level admission belongs to the payment service.

## Faults

Omit scenarioId for a successful charge and one immediate callback. To
reproduce failures, create a scenario and pass its scenarioId with the charge.
The seed is an unsigned 32-bit integer. Failure and drop decisions are separate
hash samples over seed, gateway and orderRef. The same combination reproduces
fault choices regardless of request order. IDs and real timestamps stay unique.

```json
{
  "seed": 42,
  "failureBps": 0,
  "dropBps": 0,
  "duplicateCount": 3,
  "delayMs": 1000,
  "outOfOrder": true
}
```

- Rates range from 0 to 10000 basis points. A drop suppresses every callback.
- Up to nine additional copies share the same event ID and payload.
- A stale PENDING event has its own ID and earlier observation timestamp.
  It is eligible after a terminal delivery completes or exhausts its retries.
- Delay is bounded at one hour. Send scenarioId and positive advanceMs to the
  clock route to accelerate queued deliveries, up to seven cumulative days.
  This does not change HMAC freshness, retry delays or other scenarios.
  Replaying a clock command with its original key cannot advance it twice.

## Payout artifacts

POST `/api/v1/chaos/payouts` with the gateway_admin token and an
Idempotency-Key. Include gateway, businessDate (IST), payoutRef and optionally
movementRefs to select a subset of successful operations. The simulator
calculates its demo fees from its own operation records. The transfer
instruction and original lines are frozen before report faults are applied.
GET the returned providerUrl and bankUrl separately with the admin token.
Use the [import API](../reconciliation/README.md) to submit each artifact.

For a report fault, set omit or feeError to a provider movement reference,
or set orphan to true. For independent bank behavior set bankFault to NONE,
MISSING, SHORT, EXTRA or REVERSED. SHORT and feeError change their respective
amounts by one paisa. Each payout reference is unique per gateway.

## Delivery and recovery

The provider operation and delivery rows commit together. Workers claim due
rows using SKIP LOCKED and a 30-second lease. A lost response after sending
can cause redelivery. Consumers must deduplicate by eventId.

Callbacks POST to the fixed internal webhook-intake service on port 4002 at
/api/v1/webhooks/{gateway}. Redirects are disabled. Verify x-signature against
the original bytes and x-timestamp using the hex-decoded secret selected by
x-key-id (gateway_upi or gateway_card). The signature covers Unix seconds,
a dot and the body. Each attempt signs again. HTTP 2xx acknowledges receipt.
Other outcomes retry with jitter around 1, 4 and 16 seconds before EXHAUSTED.
The provider outcome is independent of callback delivery.
