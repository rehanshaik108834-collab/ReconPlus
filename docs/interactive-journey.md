# Phase 19 · Interactive product journey

## 19.1 · Fold & Field

Use the verified repository root and Docker Desktop. Build the matching service images once. The sandbox supervisor runs in the foreground. Ctrl+C requests cleanup.

```powershell
$env:RECONPLUS_IMAGE_TAG = 'flow194'
docker compose --profile demo build migrate
docker compose --profile demo build webhook-intake payments chaos-gateway
npm run sandbox:up
```

Open [the local overview](http://127.0.0.1:41804/overview), enter the sandbox and choose **Visit store**. Guided mode shows Customer. In a pinned role, Operations can also buy. Viewer and Finance can inspect the store. Finance can refund eligible captures in Payments.

1. Open a print for details. Add First Light and High Tide for ₹2,050.00. Change quantities or use the minus button to remove a copy.
2. Choose UPI, Card or Declined card. All payment methods are synthetic. No real financial details are needed.
3. To see a decline, choose Declined card and pay. Retry with UPI. The two attempts have different payment IDs on one order. Each new attempt counts against the five available for this visit.
4. Follow **View in Payments** to the same reference. Refund the full amount, wait for Succeeded and use Back to Store to check the receipt. My payment activity shows this visit's direct purchases, including preset payments.
5. If a response is lost, leave the cart unchanged and use Retry payment. The same request key is sent again. Editing the cart or changing payment method starts a new checkout. Check the order history first. Refresh recovery depends on tab storage. With storage disabled the draft exists only in memory.

### Boundaries

- The gateway prices a maximum of three copies per print from `infra/sandbox/catalog.mjs`. The client sends product codes and quantities, never a price. `GET /api/v1/guest/store` returns the visit's catalog and receipts. `POST /api/v1/guest/checkout` accepts the cart and method or the original declined payment ID for a UPI retry.
- `infra/sandbox/actions.mjs` reserves attempts, checks duplicate request identity and submits the retry through the existing order API. The mock card decline applies only to the isolated gateway using the server-issued declined-card reference. A new generation clears purchases and ownership. Refunds use the server's original amount.
- `apps/console/src/store.tsx` and `store.css` contain the catalog, original SVG prints, cart and payment receipt. The guest-only navigation is wired in `main.tsx`, `shell.tsx`, `overview.tsx` and `roles.tsx`. Payment status comes from the dashboard API.

### Verification

With the same image tag, run `npm run console:build`, then `node tests/sandbox/store-browser.mjs` while the test slot is free. Use `$env:UI_SHOTS = '1'` to refresh the [desktop](console/store-desktop.png), [phone](console/store-phone.png), [receipt](console/store-receipt.png) and [200% text](console/store-zoom.png) previews. Run the operator suite separately with the demo stopped.

## 19.2 · Engineering view

1. In **Store**, add a print, choose UPI or Card and select **Delayed · accelerated** under **Provider confirmation**. The declined card uses a separate failure path.
2. Pay once and open **Engineering view** from the receipt. You can also open it from the matching payment in Payments. Guided mode shows Engineering. This label grants no new permissions.
3. Follow dispatch, the provider lookup and the ledger capture. Select any recorded step or timestamp to inspect its result. The event link survives refresh within the same visit. Times are recorded in IST order, including milliseconds. The capture and its lookup evidence commit together, so the payment row can have a slightly earlier timestamp than the lookup row.
4. Keep the page open until the delayed callback arrives. **Already applied** means the confirmed charge was left alone. The ledger can include a separate Charges journal for fees. A fee journal is distinct from a second capture.
5. For comparison, try **Lost · real time**. Never pay again just because confirmation is pending. A failed lookup leaves the charge pending for another check. When provider evidence conflicts, the payment service can hold the transaction for review.

| Confirmation          | First lookup eligibility             | Provider callback |
| --------------------- | ------------------------------------ | ----------------- |
| Normal                | Standard 60 seconds if still pending | Ordinary delivery |
| Lost · accelerated    | 8 seconds                            | Dropped           |
| Delayed · accelerated | 8 seconds                            | 20 seconds        |
| Lost · real time      | 60 seconds                           | Dropped           |
| Delayed · real time   | 60 seconds                           | 85 seconds        |

Lookup eligibility starts at dispatch. Callback delays start at the simulated provider. These are scheduling thresholds. Actual display time also depends on service availability, throttling and the next refresh. Only the isolated sandbox sweeps every second. Other deployments retain their 15-second sweep interval.

The guest accepts only AL, AD, RL or RD as optional confirmation codes. The server binds that choice to the checkout key and immutable order reference. The scheduler stores the deadline in PostgreSQL. Restarting the payment worker preserves it. Resetting the sandbox discards the entire visit. The inspector reads the existing payment timeline and ledger links, displaying only event type, result, time and references. Partial history is flagged. It never displays private provider payloads or credentials.

### Verify the recovery scenarios

With Docker Desktop running, the images built as above, and no other slot test active, run `npm run console:build` then `node tests/sandbox/trace-browser.mjs`. This uses a disposable test project, restarts its payments service and temporarily stops its mock gateway. The test checks concurrent modes, the persisted deadline, outage recovery, callbacks, provider charge count, payment history and capture journals. Set `$env:UI_SHOTS = '1'` for the [pending](console/trace-pending.png), [desktop](console/trace-desktop.png), [phone](console/trace-phone.png) and [enlarged text](console/trace-zoom.png) previews.

## 19.3 · Chaos simulator

The lab runs on the same flow194 services. Build the current console with `npm run console:build` and restart the sandbox supervisor after updating the code.

1. Open **Chaos simulator** in Operations. Guided and Operations can start experiments. Viewer and Finance can inspect history. A visit has five experiments of up to three payments each, independent of the five checkout attempts.
2. Run **Normal processing** with three payments. The simulated amounts are ₹101.37, ₹102.74 and ₹104.11. The first successful run adds ₹308.22 to the simulator's captured gross.
3. Choose **Decline all**, keeping the same provider, count and seed. Run it and select Run 1 under **Compare with**. The original captures stay in the dashboard. The second run adds three declines.
4. Try **Lost callbacks**. Lookups become eligible after 60 seconds. You may leave the page and return. A delay longer than 60 seconds can also let lookup win. The simulator uses ordinary burst recovery timing. The storefront's accelerated option applies only to individual orders.
5. Open an individual payment or follow **Simulator overview**. The simulator filter includes all experiments for this generation. Overall settlement figures still cover every source. **Use these settings** copies a configuration. Running it again creates another bounded experiment.

### What the evidence means

- The preset fills editable controls. Choose a mock provider, a count from 1 to 3, a whole-number seed from 0 to 4294967295, decline and callback loss chances from 0 to 100%, delay from 0 to 90 seconds, up to three extra callback copies and an optional late pending event. A percentage describes independent draws, so small samples can vary. A dropped callback has no duplicate copies. A late pending event cannot reopen a confirmed payment.
- Finished counts come from terminal payment states. Recovered payments are a subset, never added to the count twice. The progress bar measures terminal outcomes including declines. The posting count separately verifies CAPTURE journals. A missing journal view is shown as unavailable. A finished job can still be waiting for ledger entries, delayed callbacks or downstream settlement.
- The supervisor reserves an experiment before creating the scenario and burst. Retry an interrupted submission with **Retry experiment** or **Resume run**. Check history after reload before starting a new run. Settings and terminal payment outcomes stay fixed. Ledger evidence can catch up independently. Refresh and role switching preserve history. Reset clears the records but preserves spent allowances. Closing the visit discards its history.

### Verification

Run `node tests/sandbox/experiments-browser.mjs` with Docker Desktop and the matching image tag while the test slot is free. The test pauses only its own ledger worker and checks the distinction between finished and posted, repeated clicks, response loss, payment links and filtered totals. Use `$env:UI_SHOTS = '1'` to refresh [desktop](console/lab-desktop.png), [phone](console/lab-phone.png), [200% text](console/lab-zoom.png), [posting](console/lab-posting.png) and [empty](console/lab-empty.png) previews.

## 19.4 · Follow one payment

Enter the sandbox on Overview. Choose **Guided journey** there or in the sidebar. The guide is optional. Leave it to explore other screens, then return during the same visit to resume. Allow at least two minutes to start. Reset replaces the entire sandbox, including this order and its evidence.

1. Pay ₹1,200.00 for First Light with test UPI. The mock provider drops its callback. **Engineering view** shows the payment trace. The worker can look up the original charge after eight seconds. Actual recovery time varies.
2. Return to the guide. Refund ₹0.01 as a price adjustment. Expand the ledger entries to compare debits and credits. The sale less ₹28.32 in charges and the refund leaves ₹1,171.67.
3. **Compare statements** imports a deliberately incomplete first provider report. It omits the refund and declares ₹1,171.68. The actual synthetic bank credit is ₹1,171.67. The payout is held with a −₹0.01 difference and a missing refund line.
4. **Inspect case** opens the bank amount discrepancy. Follow **Back to Journey** to inspect the payment, payout or original run. **Apply corrected report** includes the missing refund. The difference becomes zero, the case resolves and both movements clear against the same receipt.
5. **Rerun reconciliation** verifies the five unchanged order journal IDs for capture, charges, refund and two allocations. The receipt is separate. Review the original held run alongside the corrected and verified runs.

Guided mode follows Customer, Engineering and Finance automatically. Manually choose Operations for checkout or Finance for subsequent actions. Viewer can inspect the evidence. Return to Guided at any time.

The guide reserves a mock UPI business date two IST calendar days after checkout so an unrelated purchase cannot change the statement population. The order and event timestamps remain real. The seeded UPI-10482 discrepancy remains independent. The guide has its own single order per sandbox generation and leaves store and experiment allowances available.

[Desktop](console/journey-desktop.png) · [Phone](console/journey-phone.png) · [Enlarged text](console/journey-zoom.png)

With the matching images built, stop the demo before running the isolated checks sequentially.

```powershell
$env:RECONPLUS_IMAGE_TAG = 'flow194'
npm run console:build
node tests/sandbox/journey-flow.mjs
node tests/sandbox/journey-browser.mjs
```
