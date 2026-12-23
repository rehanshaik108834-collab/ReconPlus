# Phase 18.1 · Local sandbox isolation decision

## Decision

Keep one prewarmed, disposable environment for one active visitor. Prepare it before admission and let other visitors keep exploring the public receipt and case. A cold start exceeds the five-second entry target. Measure the actual browser entry time again after the guest flow and seeding are implemented.

The console today has one merchant identity for payment reads, global ledger balances, a shared event stream and a shared simulator clock. In apps/ops-api/src/http.js, merchant endpoints precede session authentication. In apps/ops-api/src/auth.js, normal sessions have a 30-minute idle timeout and eight-hour lifetime. A new user row or a dashboard filter alone cannot isolate a guest. Keep the existing operations console and its sessions separate from guest traffic.

## Boundaries for the next tasks

- A trusted local supervisor owns a single slot. Only this process provisions resources. The public app must never receive the Docker socket, a Compose project name supplied by a client, or a command execution endpoint. The probe is a developer test, not a public handler.
- Give each generation fresh credentials, private PostgreSQL and Redpanda storage, an internal service network and one loopback operations endpoint. Reuse immutable images only. Do not expose the broker console or route visitors directly to the operations port. A loopback port is for local development, not a boundary between browser sessions.
- Keep the public story available independently. A guest gateway should admit one visitor atomically, bind an opaque session to the current generation and deny stale requests and live connections before routing. Use a distinct cookie name and independent connections per generation. Never forward operator cookies, credentials, authorization headers or arbitrary request paths.
- Use explicit capabilities by persona. Never grant a visitor the real admin role. Restrict experiments at the server to five per visit, three payments per experiment. Sign-in, role switches, retries and reset must not renew these budgets. Mark the seeded payment and simulator runs at creation for source filters. Distinguish filtered activity from all-source accounting totals.
- Start the ten-minute idle and twenty-minute absolute limits on admission. Ignore polling and socket heartbeats for activity. On reset or expiration, revoke access and close streams first, drain requests, destroy the generation, verify removal, provision new storage, seed and check readiness. Fail closed on cleanup errors. Persist supervisor state and recover orphaned resources after interruption before reassigning the slot.
- Next gates in order are disposable environment control, synthetic data, guest sessions, restricted permissions, persona switching, source filters, expiry, reset, resource limits and concurrent visitor tests. Check racing claims, stale tabs, queued work, role boundaries, reset during payment recovery and failure to provision. No public deployment is authorized by this decision.

## Phase 18.2 · Local supervisor

Run these commands in a trusted shell at the project root with Docker Desktop running and the verified images available. The supervisor stays in the foreground and prepares one seeded environment. Wait for the ready message. Ctrl+C requests cleanup and exits after any pending provision finishes. If a terminal was forcibly closed, let any in-flight Compose process finish, then run `npm run sandbox:cleanup` or restart the supervisor with the same image tag and Docker engine.

```powershell
$env:RECONPLUS_IMAGE_TAG = 'flow194'
npm run sandbox:up
```

- `infra/sandbox/slot.mjs` reserves the slot before awaiting a fresh health check. The internal handle is valid only by object identity. A second claim returns null. Release immediately revokes ownership, verifies cleanup, then prepares a fresh environment. Shutdown waits for pending operations. Provisioning or removal errors block further admissions.
- `infra/sandbox/docker.mjs` uses a loopback listener on 41802 as a local process lock. The listener closes incoming connections and accepts no commands. The test namespace uses 41803. Recovery records live in the current user's home under `.reconplus-sandbox` or `.reconplus-sandbox-test`. Keep these directories private and outside archives. Never delete them to bypass a cleanup failure. A different engine, unexpected directory, malformed ownership record or unverified resource removal requires operator review.
- `infra/sandbox/model.mjs` derives the isolated model from the repository Compose file. One random loopback port routes to operations. Only trusted local processes may consume it. The guest gateway runs separately from this internal endpoint.
- `npm run sandbox:test` provisions a disposable generation, simulates a supervisor exit by releasing its lock, and checks recovery plus two successive payment environments on the same port. This tests restart after provisioning, not an OS crash mid-Compose. It checks 13 healthy services, HTTP readiness, concurrent claims, rejection of old sessions and payments, absence of old credentials and removal of containers, volumes and networks.

## Phase 18.3 · Synthetic business data

Each new slot enters `seeding` after service readiness and before admission. The supervisor signs into disposable finance and simulator accounts privately, creates transactions through the normal APIs, imports the generated provider and bank evidence, and waits for actual reconciliation and ledger posting. Seed sessions are signed out before the slot becomes ready. Failed preparation blocks admission. Restart with a fresh generation instead of adding records to a partial one. A second seed of a populated slot is rejected.

| Sample activity         | Evidence                                                                                                                     |
| ----------------------- | ---------------------------------------------------------------------------------------------------------------------------- |
| Card orders 10472–10481 | Ten captures. Order 10473 has a ₹899 full refund and 10476 a ₹500 partial refund. Twelve movements clear in a single payout. |
| Two simulated declines  | The gateway declines both attempts. They have no captured value.                                                             |
| UPI order 10482         | ₹1,200.00 captured, ₹24 fee and ₹4.32 tax. Expected ₹1,171.68. The ₹1,171.67 credit leaves a −₹0.01 bank case open.          |
| Overview                | ₹17,024.49 captured, ₹1,399.00 refunded, ₹15,223.70 expected net, ₹15,223.69 received. Ledger drift is zero.                 |

The overview subtracts both bank receipts and open receivables from expected net. While the short credit is unallocated, the entire ₹1,171.68 receivable remains outstanding and the overview shows −₹1,171.67 unexplained. For the actual one-paisa shortfall, open Exceptions and choose Bank amount.

Activity uses the current IST business day. No event timestamps are backdated. The landing page illustrates a callback recovery. The seeded order uses ordinary checkout and reproduces the financial discrepancy only. Random IDs and timestamps change between generations.

Run `node tests/sandbox/preview.mjs` with the same Docker and image settings as the isolation suite, after that suite exits. It verifies duplicate rejection, viewer access, the order list and case evidence in Chrome. Set `UI_SHOTS=1` to refresh [the overview](console/seed-overview.png) and [mobile case](console/seed-case.png). The ordinary demo and public landing page are unchanged.

## Phase 18.4 · Registration-free local visits

Run `npm run sandbox:up` with the same image setting as above. It builds the console and serves the guest experience at [the local sandbox](http://127.0.0.1:41804/). Choose Open dashboard and then Enter sandbox. The story works while preparation runs. If the slot is preparing or occupied, return to the story or choose Try again later. Use Sign out to end the visit and begin replacement. Closing a tab leaves the visit subject to the idle and absolute deadlines below.

The gateway is loopback-only and intended for a trusted development computer. Avoid exposing it or the generated operations port publicly. Cookies are scoped to a host and path, not a port. Use a dedicated HTTPS host before deployment. The server retains the upstream viewer session. The browser gets a separate HttpOnly guest cookie and a sign-out proof. Session entry requires an explicit same-origin request. A visitor can read selected dashboard data. Operator login, direct merchant writes, administrative APIs and WebSocket forwarding are unavailable through this gateway. Guest data refreshes by polling every five seconds while the page is visible. The regular operator console retains its own sign-in and live updates.

- `apps/console/src/shell.tsx:267` replaces credential fields on the guest origin with a keyboard-accessible action, a repeated-click guard, status feedback and a link to the story. The existing operator form remains on the regular origin.
- `apps/console/src/live.ts:38` keeps guest identity separate from the operator socket. The guest client uses the existing polling indicator.
- After `npm run console:build`, run `node tests/sandbox/guest-browser.mjs` with the test slot free. The test checks preparation, keyboard entry, refresh, waiting and private reads in two independent Chrome contexts, plus sign-out. Set `UI_SHOTS=1` for [desktop](console/guest-entry.png), [mobile](console/guest-waiting.png) and [200% text](console/guest-zoom.png) previews. A single warm local timing is a smoke check, not a performance guarantee.

## Phase 18.5 · Restricted guest payments

The following describes the original preset. [Phase 19.1](interactive-journey.md) adds a separate catalog checkout and shares the visit allowance and refund rules.

Open Payments, choose [New test payment](console/guest-create.png) and confirm ₹1,200.00. Follow the new VISIT order until Captured. Choose [Refund test payment](console/guest-refund.png) for one full simulated return. Seeded payments stay read-only. Five single-payment attempts are available per visit. This is the current guest preset. The [Chaos simulator](interactive-journey.md#193--chaos-simulator) has a separate five-run allowance.

For this preset the gateway accepts POST /api/v1/guest/payments and POST /api/v1/guest/payments/{paymentId}/refund for financial changes. Both require a current visit, matching origin, CSRF proof, UUID idempotency key and the literal JSON body `{}`. The server chooses the amount, gateway and references. Merchant credentials stay inside the supervisor. The refund checks ownership, capture status, full remaining amount and the payment version before submission.

A new payment reserves one attempt before calling the merchant service. A timeout can leave the attempt reserved. Retry in the same dialog to recover the receipt with the same key, even when the remaining count reaches zero. Reloading discards the browser's request key, so check Payments before starting a fresh attempt. Refunds also deduplicate by payment ID. Sign out to discard this local environment.

## Phase 18.6 · Demo roles

Use the role button in the dashboard header. Choose a mode and select Apply role. Switching keeps the page, selected record, filters, visit deadline and remaining payment attempts. The choice follows this guest session across refreshes and tabs. Other visible tabs check for changes every five seconds.

| Mode             | Available actions                                                                                                                                                                                                                           |
| ---------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Guided (default) | The header follows the page. Overview shows Viewer. Payments, the simulator and failed deliveries show Operations. Payment detail, reconciliation and exceptions show Finance. Both preset actions are allowed by the gateway in this mode. |
| Viewer           | Inspect dashboard data without submitting payments or refunds.                                                                                                                                                                              |
| Operations       | Create test payments and run experiments. Refunds are blocked.                                                                                                                                                                              |
| Finance          | Request a full return on an eligible payment created in this visit. Creating payments is blocked.                                                                                                                                           |

Try opening Payments in Guided mode. Create a payment, then watch the header switch to Finance on the detail page. Pin Operations to hide the refund control. Switch back to Finance to return the captured payment. Use Guided to resume automatic page-based selection.

POST `/api/v1/guest/role/{mode}` accepts guided, viewer, operations or finance in lowercase with no body. The gateway checks the visit, request origin and CSRF proof. It rotates the proof on change, rejects switches during a financial submission and retains the same upstream viewer. The header in Guided mode describes the workflow step. Pin Viewer to enforce read-only access. These choices never grant operator accounts, administrative access or raw merchant APIs.

See [desktop](console/guest-roles.png), [phone](console/guest-roles-mobile.png) and [enlarged text](console/guest-roles-zoom.png) previews.

## Phase 18.7 · Payment sources

In Overview, select a source beside the activity period. Captured gross, refunds, the activity chart, status counts and recent payments follow that selection. Recent payments show the latest five across dates for the chosen source. Follow the chart link for the exact date range. On Payments, choose a source and press Apply to combine it with search, gateway, status and dates. Clear restores the complete list. Returning from payment detail restores the selection.

| Source      | Included activity                                                               |
| ----------- | ------------------------------------------------------------------------------- |
| All sources | Every attempt in this isolated generation                                       |
| Preloaded   | The 13 attempts recorded at setup, including both simulated declines            |
| My payments | Direct payments created after setup in this single-visitor slot                 |
| Simulator   | Simulator bursts created after setup. An empty list is expected on a new visit. |

Settlement position, bank balances, unexplained differences, settlement controls and processing health always cover all sources. Refunds follow their original payment. Changing source has no effect on authorization, the payment allowance or the ledger. Guided and Operations can run bounded experiments.

The supervisor retains the baseline payment IDs for this generation. The guest gateway accepts only `source=preloaded`, `source=mine` or `source=simulator` on list and overview reads. Omit the parameter for all sources. It rejects caller-supplied `sandboxScope` and builds that internal filter itself. Payments checks the baseline before burst membership and filters before pagination and aggregation. This assumes one isolated visitor per generation. Revisit attribution before admitting unrelated writers.

Build the matching service images once after a backend change, then use the same tag for the supervisor and tests.

```powershell
$env:RECONPLUS_IMAGE_TAG = 'flow194'
docker compose --profile demo build migrate
docker compose --profile demo build webhook-intake payments chaos-gateway
```

The isolated guest browser test submits a decline experiment through the guest interface. See the [desktop overview](console/guest-sources.png), [phone overview](console/guest-sources-phone.png) and [filtered payments](console/guest-source-list.png).

## Phase 18.8 · Visit expiration

A visit ends after ten minutes without reported activity or twenty minutes from admission, whichever comes first. All tabs using the same guest cookie share these deadlines. Closing a tab leaves the server timer running. Sign out to end the visit immediately.

During the last minute the dashboard shows an [idle warning](console/guest-idle.png) or a [final warning](console/guest-cap.png). A key press, tap, click or wheel input in a visible dashboard reports activity. A role switch or an admitted financial command also updates the idle deadline. The console groups frequent inputs into five-second windows. Background polling, reading a URL, mouse movement, focus changes and script-dispatched events do not extend the visit. The browser checks the session every five seconds while visible, so a warning or return to the entry screen can lag behind the server.

The gateway accepts an empty POST to `/api/v1/guest/activity` with the current guest cookie, matching origin and CSRF proof. It uses its own clock and never accepts a deadline from the browser. Input detection is a convenience for the UI. A client with a valid session could send activity directly, but cannot extend the absolute limit. The upstream operator timeout remains independent.

On expiry the supervisor revokes the visit, aborts upstream work, discards late results and starts replacement of the disposable generation. Browser data queries are cleared on session loss. A new visitor can enter after cleanup, preparation and seed verification finish.

Run `npm test -- tests/sandbox` for exact time boundaries and timer-only cleanup. The guest browser check uses a controlled gateway clock and a second disposable generation to test renewal and expiration without waiting twenty minutes. Production uses the server clock.

## Phase 18.9 · Reset the sandbox

On Overview, choose **Reset sandbox**. Cancel or press Escape to keep your work. Confirming removes the current generation, including payments, refunds and experiments. The gateway immediately rotates the visitor cookie, session identity and request proof. It reserves the workspace during cleanup and seeding. Reloading shows the same progress screen.

The reset is available once per visit in any demo role. It preserves the role, remaining payment and experiment allowances and original absolute deadline. It counts as activity. A financial submission in flight blocks reset until the submission returns. Work already queued inside the disposable stack is discarded with that stack. Other visitors cannot claim the replacement while it is reserved. If cleanup fails, admission stays blocked until recovery. Expiration still applies while waiting.

POST `/api/v1/guest/reset` requires a same-origin request with the guest cookie, current CSRF token and an empty body. A 202 response reserves a replacement. Poll the current session until `resetting` clears. A new payment ID belongs only to its generation. The [phone](console/guest-reset-phone.png) and [desktop](console/guest-reset.png) confirmation previews show what will be lost.

## Phase 18.10 · Local resource limits

These are local defaults for a single visitor and one gateway process. Each request group has a fixed burst allowance and replenishes independently. No per-client identity map is allocated. Session polling is separate from payment reads and changes. Sign-out remains available when the active visit has used its request allowance.

| Group                       | Burst | Refill                 |
| --------------------------- | ----: | ---------------------- |
| Entry requests              |    10 | One every five seconds |
| Fresh admissions when ready |     3 | One per minute         |
| Other anonymous requests    |    60 | Three per second       |
| Active session reads        |    30 | Two per second         |
| Data reads                  |    90 | Six per second         |
| Changes including activity  |    30 | One per second         |

At most 12 data reads can be in progress. Throttled requests receive HTTP 429 with Retry-After in seconds. A payment limit or a used reset is a separate visit rule. The gateway accepts 64 connections, 100 requests per socket, 64 headers, a ten-second header timeout, a fifteen-second request timeout and five seconds of keep-alive. The public story uses no guest data requests.

Only the generated Compose project is modified. Each service has a one-CPU ceiling and 128-process limit. Memory limits are 1536 MiB for Redpanda, 768 MiB for PostgreSQL and 384 MiB per other service. JSON logs rotate at 5 MiB with two files. The isolation test inspects the running containers and exercises replacement and recovery. These limits do not bound Docker Desktop as a whole or impose a filesystem quota on the volumes.

These choices suit local testing. The gateway remains loopback-only. They do not provide public traffic protection or a distributed quota.

## Phase 18.11 · Multi-visitor verification

The local sandbox supports one active visitor. Other visitors can read the public story and retry entry. There is no waiting queue. Reset reserves the replacement for the current visitor. Expiration opens a fresh competition for admission once cleanup and seeding have completed.

From the project root, with Docker Desktop ready, use the current service images. Build them once as shown in Phase 18.7 using the same tag. Run these checks sequentially because they share a test lock.

```powershell
$env:RECONPLUS_IMAGE_TAG = 'flow194'
npm run sandbox:test
npm run console:build
node tests/sandbox/guest-browser.mjs
npm run sandbox:visitors
```

The visitor check uses four independent Playwright HTTP clients with separate cookies and a copy of the winning cookie to simulate a stale tab. It checks concurrent admission, lost role authority, duplicate submission, reset during pending recovery, expiration and the next visitor's ledger. The dropped callback comes from the private test harness. The test advances the gateway clock for expiry. It uses real Docker provisioning and fresh storage throughout.

Two full handoff runs passed. On the final run with default Compose settings, the reset took about 47 seconds. One of four clients entered initially and one of three entered after expiry. The second visitor saw the baseline 13 payments, five unused attempts and neither prior transaction. Earlier runs exceeded the 180-second replacement check during local Docker startup, including one with serialized startup. The default remains unchanged. A failed rebuild must never grant access to partial state.

Warm local entry measured 886 ms in the resource-limited guest browser run. Cold replacement and warm entry measure different operations. These samples do not establish public hosting performance.

## Reproduce the local check

From the verified project root with Docker Desktop running and the Phase 18.7 images built, run the following in PowerShell.

```powershell
$env:RECONPLUS_IMAGE_TAG = 'flow194'
npm run sandbox:test
```

The current test adds orphan recovery before the original pair of financial checks. The timing table below is the historical Phase 18.1 baseline.

## Evidence

| Local check                              |      First generation |     Second generation |
| ---------------------------------------- | --------------------: | --------------------: |
| New stack to readiness                   |              16.951 s |              22.646 s |
| Viewer login and complete empty overview |                131 ms |                110 ms |
| Teardown and absence checks              |               4.252 s |               4.917 s |
| Captured / expected net                  | ₹1,200.00 / ₹1,171.68 | ₹1,200.00 / ₹1,171.68 |

The second generation rejected the retired viewer cookie with 401 and returned 404 for the previous payment using the new merchant credential. Both accepted the same synthetic order reference and reported zero unexplained paise. No containers, networks or volumes remained under either test project label. The original demo stayed separate. A first run hit a connection reset when the port was reused. Closing HTTP connections across teardown fixed the rerun.

These are two sequential local samples with cached images and a running demo. They do not measure public guest latency, concurrent visitor isolation, recovery from a hard kill, or hosting capacity. The test uses existing synthetic viewer login internally. Anonymous access remains disabled.

## Guest experiment API

GET and POST /api/v1/guest/experiments are the only guest lab routes. GET returns run settings, safe payment references, progress, posting counts and the remaining budget for this generation. POST requires the active Guided or Operations session, matching origin and CSRF proof, a UUID request key and a strict JSON object of at most 512 bytes. Its fields are gateway, count, seed, decline, drop, delay, copies and reorder. See the interactive journey guide for ranges. The supervisor signs into the disposable operations service privately on first use. It issues separate scenario and burst commands using stable server keys and checks the resulting jobs and capture journals. No admin session, scenario IDs, upstream command keys or free-form paths are exposed. Expiry aborts upstream reads and commands. The generation and its credentials are destroyed together. The normal operator simulator is unchanged.

## Phase 19.4 · Guided order

GET /api/v1/guest/journey reads progress inside the current lease. POST to that path followed by /checkout, /refund, /settle, /correct or /verify accepts no body and requires the current CSRF proof. Guided can perform each step. Operations can start checkout. Finance can perform the later steps. Viewer has read access only. A future step returns 409. Accepted and repeated commands return 202. Poll for completion before continuing.

One controller per generation owns the order, refund, settlement scope, immutable bank receipt and provider revisions. It uses stable keys for retries. The guest cannot choose a different payment, amount, report or privileged operation. Leaving the guide preserves progress. Retiring the lease cancels pending work. A fresh checkout cannot start with less than two minutes left. The guide reserves a separate synthetic business date only when sandbox store support is enabled. See [the guided walkthrough](interactive-journey.md) for evidence and checks.
