# ReconPlus reliability measurements

**Local synthetic data · Phase 14 verified**

## 17 December 2026 · Phase 14.5 passed on the destination laptop

One uninterrupted run of `npm run load:test` passed under project
`reconplus-load-2142bb76-65a3-431a-8dfe-240f984f162b`. The independent
[rescore](README.md) returned exit 0 and reproduced the [full report](phase-14.5.json)
byte for byte before publication formatting. Both issue lists were empty.
No work was resumed, excluded or combined with another project.

| Stage     | Admitted / requested | Send time (s) | Admission p95 (ms) | Webhook p95 (ms) | Capture to journal p95 (ms) |
| --------- | -------------------: | ------------: | -----------------: | ---------------: | --------------------------: |
| Smoke     |        1,000 / 1,000 |            40 |               8.29 |             5.35 |                          73 |
| Sustained |      15,000 / 15,000 |           600 |               8.83 |             5.07 |                          75 |
| Burst     |            100 / 100 |          0.16 |             158.76 |             5.48 |                         105 |
| Soak      |        3,600 / 3,600 |         1,800 |              10.65 |             5.70 |                         109 |

The strict p95 limits were 300, 200 and 5,000 ms respectively. Sustained
admission was 25/s, with 24.98 completed per second including the 0.51 s
drain. All 100 burst requests overlapped. Each stage had complete timing
and queue samples, zero admission errors, zero callback failures or repeat
successes and no scheduling pauses. The slowest individual soak admission
took 665.03 ms. The admission gate applies to p95.

### Delivery, settlement and financial controls

- Twenty workers delivered 1,000 signed retries in 883.79 ms. Acknowledgment
  p95 was 29.12 ms. Every retry returned the original receipt and added
  no receipt or journal.
- The provider import reached READY in 597.93 ms. All 10,000 lines were
  present with net 585,747,937 paise. Repeating the upload returned the
  original import. This workload measures ingestion and retry.
- All 20 deliberately dropped callbacks recovered by lookup after one dispatch
  each. Maximum recovery time from PENDING was 60.99 s against 90 s allowed.
  No delivery exhausted its retries and no lookup recovery also had a receipt.
- Before the restore probe there were 19,720 captures and 19,700 acknowledged
  deliveries with matching receipts. The remaining 20 were the deliberate
  drops. Independent comparisons verified provider records, amounts, fees,
  tax, account postings, sealed journals and reconciliation projections.
  All 39,440 journals balanced. Debits and credits were each 1,209,966,281
  paise, with zero drift, duplicate captures, conflicts or missing acknowledgments.

### Backup and replay

The reconciliation backup preceded one probe payment. The other five backups
followed the probe and writer shutdown. Restoring all six databases took
20.06 s, or 22.32 s including replay and verification. Backup and probe
time was 12.23 s. Migration histories matched. Replaying three payment and
two ledger events increased the reconciliation inbox from 98,600 to 98,605.
Replaying all five again left it at 98,605.

Restored controls matched the live checkpoint, including 19,721 captures,
19,701 receipts, 39,442 journals and matching journal, import and audit
digests. Debits and credits each totaled 1,209,990,891 paise. Drift and
database deadlocks were zero.

### Environment and limits

Windows 11 Home x64, Intel Core i5-13450HX, 10 cores, 16 logical processors,
15.7 GiB usable RAM, WSL 2, Docker Desktop 4.103.0, Linux engine 29.10.2,
Compose 5.8.1 and 7.61 GiB engine memory. Host Node.js 24.24.0 and npm
11.21.3 ran the tools. Application containers used Node.js 26.15.0.
Fresh images used default scheduling, seed 14042, six topics with three
partitions each, and the existing load overlay. PostgreSQL reported fsync,
synchronous commits and full-page writes enabled.

The sampler collected 149 resource snapshots. Minimum sampled host memory
during sustained traffic was 1,083.77 MiB. The longest in-stage resource
gap was 17.48 s. The short burst fell between Docker samples, as allowed by
the original scorer. Both SQL snapshots and all 100 latency samples were
recorded. The result applies to this local synthetic environment. The
original laptop's slowdown remains unexplained.

## Historical measurements on the original laptop

The following records describe earlier fixtures. None contributed to the pass.

## 17 December 2026 · Local verification after the transfer checkpoint

**Incomplete.** The [diagnostic evidence](local-diagnostics.json) includes
separate checks on retained data. The fixture spans interrupted workloads.
That fixture did not produce continuous throughput or a full 30-minute soak.

The first run, `reconplus-load-752d3f17-84ce-4d55-a3c7-51c32fe9f4ac`,
passed smoke and stopped during sustained traffic. After drain all 10,670
payments had receipts and 21,340 journals balanced. Four deliveries exhausted
their retries. This run preceded the payment changes.

The dispatcher now schedules recovery with the first lease. Terminal
transitions stop polling and clear the review flag in the same transaction.
Callbacks reuse an identical provider binding on the locked payment. The
new deadline test checks the original pending event even after a retry.

The updated build ran as `reconplus-load-f0f4382b-425a-47b8-b4d8-ebe596fa8213`.
Smoke passed. Windows processor performance fell to roughly 8–17% of nominal
during sustained traffic. Docker stopped reporting samples. The driver was
stopped and all 8,251 committed payments reconciled. Seven provider lookup
recoveries already had receipts. The independent duplicate test sent 1,000
signed requests through 20 workers. Its p95 was 81.39 ms with zero extra
receipts and zero extra journals.

### Independent short runs on the updated build

| CPU allocation | Workload | Admitted | Admission p95 (ms) | Webhook p95 (ms) | Journal p95 (ms) |
| -------------- | -------- | -------: | -----------------: | ---------------: | ---------------: |
| Overlapping    | Smoke    |    1,000 |              52.81 |            26.35 |              256 |
| Overlapping    | Burst    |      100 |             521.60 |            20.49 |              283 |
| Separate       | Smoke    |    1,000 |              44.45 |            25.82 |              208 |
| Separate       | Burst    |      100 |             281.66 |            15.48 |              181 |

Operations and payment replicas plus the driver used CPUs 0–7 throughout.
Initially the other containers shared CPUs 0–3. In the second pair PostgreSQL
used 8–11 and the remaining services used 12–15. Both bursts reached 100
overlapping requests. A single passing burst does not establish repeatability.

### Interrupted soak and independent recovery drill

At two requests per second, the host slowdown recurred about 17 minutes into
the soak. The last driver sample was at 1,250.93 seconds. The safeguard
stopped the driver after missed Docker samples and sustained low CPU speed.
The measurements do not identify the cause. After drain, all 12,912 payments
had receipts. One callback exhausted retries. The data remained available
for the following diagnostic checks.

- A further 1,000 payments supplied sufficient eligible mock UPI records.
  The 10,000-line import reached READY in 744.65 ms. Its retry returned
  the original import.
- All 20 deliberate drops recovered within 70.39 seconds. The full fixture
  also had 12 lookup recoveries with receipts, including the seven above.
  Both the unexpected recoveries and the exhausted delivery fail scoring.
- Before the restore probe, all 13,932 payments matched the source records.
  There were 13,911 acknowledged callbacks, one exhausted delivery with a
  receipt, and 20 intentional drops. All 27,864 journals balanced. Debits
  and credits each totalled 853,612,973 paise.
- One probe payment advanced the live checkpoint to 13,933 captures.
  All six databases restored and all five missing events replayed twice.
  The restored controls matched the checkpoint, including 27,866 journals,
  import and audit digests, and zero drift. There were zero deadlocks.

## 17 December 2026 · Afternoon runs with host stalls

Three more attempts passed smoke and stopped during sustained traffic.
After the queues drained, all committed payments were captured. The
independent checks matched every acknowledged delivery to a receipt, verified
provider lookup for missing receipts and found zero net posting drift.

| Project                                               | Captures | Receipts | Sealed journals | Lookup without receipt |
| ----------------------------------------------------- | -------: | -------: | --------------: | ---------------------: |
| `reconplus-load-e02b5da0-1aef-46ed-85d3-cbbcfc2d2645` |    4,088 |    4,088 |           8,176 |                      0 |
| `reconplus-load-c3f7ecef-93c7-4a5e-a9a2-93f946ef887a` |    7,635 |    7,633 |          15,270 |                      2 |
| `reconplus-load-d8764250-f49e-4253-813e-198d132c4552` |    8,264 |    8,264 |          16,528 |                      0 |

The 4,500 microsecond group commit experiment with no sibling requirement
reduced smoke WAL writes from 10,672 to 4,340. The final experiment also
restricted workers and storage to CPUs 0–3, the two sets of HTTP replicas
and driver to 0–5, and used warning-level logs for payments and operations.
Neither prevented a prolonged host slowdown. Both changes were reverted.
Windows recorded processor performance near 16.7% of nominal for several
minutes in both runs. This counter cannot identify the underlying cause.

### Earlier afternoon attempts

Both runs used CPUs 0–7 for the driver and HTTP replicas of operations and
payments, and 0–11 for other services. Both passed smoke. Resource samples
stopped for about five minutes during sustained traffic. Neither run passed.
The soak was stopped early in each case. Totals below include the partial
soaks. No restore was attempted on either fixture.

| Run prefix | Sustained 202s / 15,000 | Committed | Accepted/s | Admission p95 (ms) | Journal p95 (ms) | Failed callback attempts | Burst admission p95 (ms) |
| ---------- | ----------------------: | --------: | ---------: | -----------------: | ---------------: | -----------------------: | -----------------------: |
| 9b19b8c1   |                  14,881 |    14,915 |      16.64 |             125.04 |           24,545 |                       15 |                   542.72 |
| e18801a2   |                  14,899 |    14,947 |      17.41 |             213.39 |              984 |                       17 |                   180.86 |

- `reconplus-load-9b19b8c1-073b-46dd-8e32-2b1c0bfa88ee` ran with the
  earlier 768 MiB database limit. Of 16,060 captures, 16,058 acknowledged
  callbacks matched receipts. Two deliveries exhausted retries. One had
  a receipt and one required provider lookup without a receipt. All 32,120
  sealed journals balanced.
- `reconplus-load-e18801a2-40e9-4ea3-9468-8cff3a85cb46` used the larger
  database cache and 30-second probe interval. All 16,083 captures had
  receipts, including both exhausted deliveries. The 32,166 sealed journals
  balanced. The changed configuration alone did not eliminate the stall.

## 17 December 2026 · Morning workers, interrupted benchmark

The [completed stages](interrupted-run.json) came from
`reconplus-load-9b77fb81-5a04-4571-81bd-83d57023e3bd`.
The operations and payment HTTP replicas and driver used logical CPUs 0–7.
The database, broker and background workers had CPUs 0–15 available.
The new delivery functions were active. Smoke accepted 1,000 of 1,000.

| Workload  | Successful responses | Admission p95 (ms) | Webhook p95 (ms) | Journal p95 (ms) |
| --------- | -------------------: | -----------------: | ---------------: | ---------------: |
| Smoke     |                1,000 |              77.47 |            61.71 |            1,110 |
| Sustained |               14,922 |              95.64 |            46.26 |            1,368 |
| Burst     |                  100 |           1,334.16 |           115.37 |              868 |

Sustained throughput was 18.30/s over 815.25 seconds. There were 19 HTTP
503 responses, 58 timeouts and one reset. Of 14,955 commits, 33 had no
successful response. The driver measured 215.19 seconds of schedule
adjustment, 11 missed queue samples, five callback errors and one repeated
success. Docker resource samples were 238 seconds apart during a host stall.
Percentiles describe successful samples only. The 1,000 intentional retries
created no additional journals or receipts but missed the 200 ms target at
205.48 ms p95. The 10,000-line import reached READY in 1.47 seconds.

Windows recorded lid-triggered Modern Standby at 10:03:11 IST, after the
sustained and burst failures. The soak was interrupted and Docker stopped
responding to service queries. This run cannot establish end-to-end integrity
or restoration. The successful restore below belongs to an earlier build.
Keep the individual stage files under coverage/load for diagnosis. Repeat
the entire workload on an awake, idle runner before signing off.

## 17 December 2026 · Full rate with delayed journals and interrupted soak

The [third full measurement](standby-run.json) recorded all 15,000 admissions
in 600 seconds with zero admission or callback errors. Admission p95 was
92.88 ms and callback p95 was 63.17 ms. The capture journal p95 of 23.798 s
and burst admission p95 of 907.61 ms failed before the host entered standby.
The queue took 14.19 s to drain after sustained traffic. The 1,000 intentional
retries added no receipts or journals. The 10,000-line import was ready in 1.23 s.

Windows recorded lid-triggered Modern Standby at 08:52:49 IST and resumed at
09:29:14. Resource samples were 2,175.78 seconds apart during that interval.
The two-per-second soak had 3,213 successful responses, 356 service-unavailable
responses and 31 timeouts. Of 3,238 committed payments, 25 had no successful
client response. The gateway observed 47 unsuccessful callback attempts and
one repeated success. There were 709 provider recoveries with a receipt.
The report retains all missed targets. The separate deliberate-drop test
recovered 20 of 20 in at most 67.02 s. All six restores matched the checkpoint
of 19,359 payments and 38,718 journals after double replay, with zero drift.

This measurement used CPUs 0–7 for the HTTP replicas and driver, 0–15 for
other services. The image predates the shared delivery locking and progress
notification optimization. An earlier smoke test restricting every service
to CPUs 0–7 missed the five-second journal target at 5.56 s.

## 16 December 2026 · Second full measurement

The [second run](second-run.json) used two payment and two operations HTTP
replicas, combined database writes and batched broker commits. Sustained
traffic admitted 14,822 requests at 19.15/s with 14,845 commits. Admission
p95 fell to 82.49 ms for successful requests, but 140 requests returned 503
and 38 timed out. Two queue samples were missed and nine callback attempts
failed. Burst p95 was 327.42 ms. The 30-minute soak accepted all 3,600 at
2/s. The six restored databases held 19,566 payments and 39,132 journals
with zero drift. One recovery also had a receipt. The scorer now reports that
as a failed check while preserving the rest of the evidence.

## 16 December 2026 · Original baseline

The short run met 25 requests per second. Over the longer run the client
received 18.54 successful responses per second. Admission exceeded the 300 ms
p95 target during both sustained traffic and the concurrent burst.
All committed payments reconciled to provider records and balanced postings.

| Workload  | Requested | HTTP 202 | Committed | Accepted/s | Completed/s | Drain (s) |
| --------- | --------: | -------: | --------: | ---------: | ----------: | --------: |
| Smoke     |     1,000 |    1,000 |     1,000 |      25.00 |       24.69 |      0.51 |
| Sustained |    15,000 |   14,824 |    14,856 |      18.54 |       18.45 |      5.30 |
| Burst     |       100 |      100 |       100 |      90.09 |       27.17 |      2.57 |
| Soak      |     3,600 |    3,600 |     3,600 |       2.00 |        2.00 |      0.64 |

| Workload  | Admission p95 (ms) | Acknowledgment p95 (ms) | Journal p95 (ms) | Journal p99 (ms) |
| --------- | -----------------: | ----------------------: | ---------------: | ---------------: |
| Smoke     |              52.37 |                   24.13 |              188 |              236 |
| Sustained |             539.48 |                   79.20 |            4,328 |            8,869 |
| Burst     |           1,005.46 |                   44.71 |              408 |              420 |
| Soak      |              90.56 |                   30.40 |              222 |           38,909 |

See [measurement definitions](README.md) and the [full distributions, images,
queue samples and failed checks](benchmark.json). Latencies use successful
samples. The sustained run had incomplete coverage and cannot certify the targets.

### Sustained workload and recovery

The driver scheduled 15,000 attempts over 600 seconds. It recorded 199.76 s
of scheduling delays and took 799.78 s to send and await responses. The
monotonic and wall clocks disagreed by 2.72 s over the measured window.
Three queue reads failed. The longest resource sampling gap was 192.68 s.
The highest observed pending count was 1,172 and oldest pending age 243.65 s.
One waiting lock was sampled at peak. PostgreSQL logged statement and lock
timeouts. The final database statistics reported zero deadlocks.

176 attempts lacked a successful response (1.17%). There were 112 HTTP 500s,
11 HTTP 503s, 49 timeouts and four fetch failures. Of those 176, 32 committed
and 144 did not. The gateway recorded 13 unsuccessful callback attempts.
One event exhausted retries but its signed receipt was already present.
Every acknowledged callback had a matching receipt. The later payment HTTP
change maps pool acquisition timeouts to retryable 503s. Its effect on the full
workload remains unmeasured. A subsequent smoke run with the updated code
accepted all 1,000 requests in 40.04 s and drained in 4.63 s. Admission,
callback and journal p95 were 133.6 ms, 36.1 ms and 1,269 ms respectively.
The standalone recovery regression also encountered a 45-second timeout
waiting for dispatch evidence during a stall. The unchanged rerun passed,
recovering all 20 drops in at most 70.06 s.

Earlier attempts also stalled under host memory pressure. One stopped when
the sampler timed out. The driver now counts missed reads and pauses instead
of generating a catch-up burst. After the sustained run Docker was restarted
with the same isolated volumes before continuing. The burst measures 100
distinct orders after restart. The service sampler missed that short window.

### Integrity and restoration

- Replaying one signed event 1,000 times at concurrency 20 took 3.43 s.
  Acknowledgment p95 was 131.41 ms. No new receipt or journal appeared.
  Five additional retries occurred outside the deliberate flood.
- The 10,000-line provider import reached READY in 1.14 s. An identical
  retry returned the same import. The verified net total was 585,960,205 paise.
- A host interruption ended the first soak after 3,128 committed orders.
  They remain in the financial totals and are excluded from the timed stages.
  One payment recovered by provider lookup also had a receipt. The replacement
  soak ran continuously for 1,800 seconds. Broker replay overlapped its start,
  with journal latency reaching 55.14 s. A truncated Docker log read initially
  hid callback samples. All 3,600 event IDs were matched to the payment and
  simulator databases using the retained log tail.
- The separate fault exercise recovered all 20 intentionally dropped
  callbacks through lookup within 65.59 s of pending. Each had one dispatch.
  The source contained 22,704 captures, 22,684 receipts and 45,408 journals.
- A final probe took the checkpoint to 22,705 payments and 45,410 journals.
  Six logical restores took 55.37 s, or 68.01 s including replay and checks.
  Applying five missing events twice left the expected inbox count and
  identical checkpoint controls. Debits and credits each totaled 1,393,455,338
  paise. Journal, audit and import digests matched.

### Baseline environment

Windows, Intel Core i7-13620H, 16 GB RAM, Docker Desktop Linux engine 29.6.1,
about 7.6 GiB VM memory, logical CPUs 0–11 assigned to the load stack.
PostgreSQL had a 512 MiB limit and Redpanda 1,280 MiB. Each topic used three
partitions and one replica. The workload seed was 14042. Peak sampled service
memory was 1,636 MiB during sustained load and 1,485 MiB during the soak.
Host memory fell below 1 GB available during stalls. This is a correlation.
These measurements cannot distinguish host paging from storage stalls or
pool contention as the primary cause.
