# Phase 15 verification · 17–18 December 2026

**Scope** — local demonstration of synthetic INR payments. The [runbook](README.md) and [architecture diagrams](architecture.md) describe the verified workflow.

## Baseline and changes

The source was a fresh extraction of `ReconPlus-Phase14.5-Verified.zip` with 264 files, SHA-256 `016BCFF6420060EBFF0DD9EDA59066FDCE5525FA21010A0C6C4602C8D11BAA30`. No Git history was transferred. The release used a second isolated copy, unique Compose identity, dedicated image tag, separate secrets and loopback ports. The working tree and candidate were compared against the original manifest.

The base Compose file, nine test overlays and the webhook and integration Dockerfiles now propagate `RECONPLUS_IMAGE_TAG`. The default remains `local`. This prevents a separately tagged build from replacing an older checkout's local images. A browser tab icon and a Chrome decoding check were added. The service logic, migrations, lockfiles, load generator and scoring thresholds are unchanged.

## Local release checks

Windows, Node 22.23.5, npm 11.8.0 and Docker Engine 29.6.1 with Linux containers. Docker suites ran sequentially. The [command list](README.md#repeat-the-release-checks) gives the order.

| Check                        | Observed result                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| ---------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 15.1 Isolation               | Default and isolated Compose configurations validated. After verification the four original local image IDs and earlier ReconPlus counts of 315 containers, 40 volumes and 20 networks were unchanged.                                                                                                                                                                                                                                                              |
| 15.2 Build and provisioning  | Locked install, lint, formatting, type checks, 120 tests in 24 files and console build passed. Both migration repeats applied zero changes. Verified 40 migration records (count corrected in Phase 20.2) across six databases, 60 cross-database denials, invalid password rejection, rollback and persistence across database and broker restarts. Seven shared tests passed.                                                                                     |
| 15.3 Admission and webhooks  | 100 simultaneous identical checkouts produced one attempt and one provider charge. Conflicts were blocked. Lookup recovered a lost response. Five signed copies produced one capture. A durable receipt survived a crash before acknowledgment.                                                                                                                                                                                                                     |
| 15.3 Recovery and accounting | Worker restart retained retry state. Owner replay, lease expiry and healthy partition progress passed. The 100-capture run with 90 redundant callbacks and 20 recoveries took at most 74.71 seconds to recover a missing callback. The ledger variant took at most 68.22 seconds and yielded 100 capture and 100 charge journals with zero drift. Invalid journals failed. A balanced omission was detected. Two simultaneous ₹700 refunds could not exceed ₹1,200. |
| 15.4 Settlement              | 100 captures, 98 matched lines, 97 cleared payments, two held payouts and three primary faults for missing, fee and orphan evidence. Unchanged replay added zero postings. Independent bank shortfall of one paisa, corrections, overlapping statements and a post-payout refund passed. Unit tests also covered duplicate lines and delayed books.                                                                                                                 |
| 15.5 Operations and browser  | Direct role denials, forged role, CSRF, revoked session, stale write, audit, idempotent retry, live outage and resync passed. Chrome exercised all four roles, mobile views, refunds, both report imports, case history, replay and expiry. The separate demo brought up 13 healthy services. Keyboard sign-in and inspection, three held-scenario payments, three dropped callbacks, and two seed-42 mixed jobs passed.                                            |
| 15.6 Evidence                | Offline scoring returned zero misses and reproduced the raw report byte for byte. The formatted published JSON had identical values. The saved burst recorded 100 overlapping requests.                                                                                                                                                                                                                                                                             |

## Archive verification

The runtime checks and archive preflight ran on 17 December. Final packaging resumed on 18 December after a pause. The 268-file release consists of the 264 original paths plus three release guides and the browser icon. The archive check compared all runtime, test and configuration files to the tested candidate. It preserved all 17 allowlisted evidence files, compared migrations and lockfiles with the baseline, and excluded local credentials, dependencies, generated bundles, test logs, dumps and unrelated coverage. The clean preflight extraction passed locked installation, repository checks and offline rescoring. Verify the final ZIP against the accompanying SHA-256 file before extraction.

## Findings and retests

Phase 20.2 correction, 26 December 2026. The initial table reported 41 migration records. The six databases contain 18 shared applications and 22 service migrations. The original and current SQL checksums matched all 40 records.

The extra Chrome walkthrough found a missing favicon (404). A new check initially failed lint on the browser Image constructor. The test now uses the browser global explicitly. The build, repository checks, full Chrome suite and guided demo passed after the fix. The only HTTP error in the repeated walkthrough was the expected 401 for the initial signed-out session probe. Vite reported dependency-level `use client` warnings in this client-only build.

## Historical measurements and limits

The [full measurements, including failed attempts](../reliability/results.md) come from the uninterrupted **Phase 14.5** run on the other laptop. Phase 15 rescored the saved data. No new load test or restore was run. The original laptop's slowdown remains unexplained.

| Historical workload | Result                                                                                                                                                            |
| ------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Sustained           | 15,000 admissions in 600 s. Admission, webhook and capture-to-journal p95 were 8.83, 5.07 and 75 ms.                                                              |
| Burst and soak      | 100 concurrent admissions at 158.76 ms p95. The 30-minute soak admitted 3,600 payments.                                                                           |
| Retry and recovery  | 1,000 duplicate deliveries added zero receipts or journals. All 20 intentional drops recovered within 60.99 seconds.                                              |
| Import and controls | 10,000 lines ready in 597.93 ms. Before the restore probe, 19,720 captures and 39,440 journals with zero drift.                                                   |
| Restore             | Six databases restored and checked with replay in 22.32 seconds. The probe added one capture. Replaying the same five events again left the projection unchanged. |

The raw report SHA-256 is `093D1DC3A4FEED24BF5A5899730F199683AD6DD731D903F8E44ADCC8F0EAEB5E`. Preserve the 17 inputs and outputs as one set. Check burst overlap explicitly when reviewing older reports because the scorer accepts legacy inputs without that field.

[Hosted CI](../../.github/workflows/quality.yml) defines the Node 22, 24 and 26 install and repository checks. Only the local runtime was used for the host checks here. The Docker, migration and browser suites remain separate release checks. Automating those suites on a capable isolated runner would improve continuous coverage. No remote workflow, publication or production deployment was performed.

This demonstration uses one synthetic merchant, local credentials, a single PostgreSQL instance and a single plaintext broker on a private network. Keep it on a trusted development machine. Real-money use requires separate provider integration, security and accounting review, secured infrastructure, operational ownership and tested recovery objectives.
