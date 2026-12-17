# ReconPlus Phase 14.5 completion report

**Verified on 17 December 2026 · Phase 15 awaits approval**

Project `reconplus-load-2142bb76-65a3-431a-8dfe-240f984f162b` passed the entire
workload in one continuous run. The full test and independent rescore both
exited 0 with empty issues lists. The two raw reports had identical SHA-256
hashes. No prior measurements contributed to the score.

## What changed

The destination laptop used a checksum-verified portable Node.js 24.24.0
with npm 11.21.3. WSL 2 and Docker Desktop 4.103.0 were installed with
approval. Windows deferred Virtual Machine Platform activation on the
first restart. The next boot completed it. The compute and networking
services then ran and Docker reported a working Linux engine.

The benchmark built fresh images, created synthetic credentials and used
default CPU scheduling on an Intel Core i5-13450HX. Docker had 16 logical
CPUs and 7.61 GiB memory. The original application optimizations passed
without further changes. PostgreSQL fsync, synchronous commits and
full-page writes were enabled. No thresholds or security controls changed.

## Measurements

| Workload                        |      Admitted | Admission p95 | Webhook p95 | Capture to journal p95 |
| ------------------------------- | ------------: | ------------: | ----------: | ---------------------: |
| Smoke, 40 seconds               |   1,000/1,000 |       8.29 ms |     5.35 ms |                  73 ms |
| Sustained, 25/s for 600 seconds | 15,000/15,000 |       8.83 ms |     5.07 ms |                  75 ms |
| 100 overlapping requests        |       100/100 |     158.76 ms |     5.48 ms |                 105 ms |
| Soak, 2/s for 1,800 seconds     |   3,600/3,600 |      10.65 ms |     5.70 ms |                 109 ms |
| Required p95                    |               |       <300 ms |     <200 ms |              <5,000 ms |

- Every stage had zero admission or callback errors, zero repeated successful
  deliveries and complete queue samples. Sustained traffic drained in 0.51 s.
- All 1,000 signed retries returned the same receipt. Acknowledgment p95 was
  29.12 ms. There were no additional receipts or journals.
- The 10,000-line provider import reached READY in 597.93 ms and matched the
  expected net total. Retrying returned the original import.
- All 20 intentional drops recovered within 60.99 s against the 90 s limit.
  No delivery exhausted its retries. All 19,700 acknowledged events had
  receipts. The other 20 captures were the intentional drops.
- The source had 19,720 unique captures and 39,440 balanced journals.
  Independent provider, receipt, journal and projection comparisons passed.
  No duplicates, unexplained discrepancies or ledger drift were found.
- One probe advanced the live checkpoint to 19,721 captures and 39,442 journals.
  Six logical restores took 20.06 s, or 22.32 s including replay and verification.
  Replaying the five missing events twice preserved the expected inbox size.
  Restored journal, import and audit digests matched. Debits and credits each
  totaled 1,209,990,891 paise. Drift and deadlocks were zero.

## Checks and files

`npm ci --ignore-scripts` passed. Both the preflight and post-benchmark
`npm run check` passed ESLint, Prettier, both TypeScript checks and all
120 tests in 24 files. The benchmark cleaned up its own isolated resources.

Updated `START-HERE.md`, `CODEX-HANDOFF.md`, `DEVELOPMENT-TRACKER.md`,
`README.md`, `docs/reliability/README.md` and `docs/reliability/results.md`.
Added `docs/reliability/phase-14.5.json` and the matching raw evidence
directory under `coverage/load/`. The transfer ZIP also includes this
completion report and a summary of the verification commands.

Extract the ZIP into a new directory. To rebuild the score from the
included evidence, run the following from the extracted ReconPlus folder.

```sh
npm run load:report -- reconplus-load-2142bb76-65a3-431a-8dfe-240f984f162b
```

Expect exit 0, `Target misses []`, no resumption, no interruption and zero
unscored payments. Raw report SHA-256 is
`093d1dc3a4feed24bf5a5899730f199683ad6dd731d903f8e44adcc8f0eaeb5e`.

## Remaining limits

No open Phase 14.5 defect was found. The prior laptop's slowdowns remain
unexplained. These are local synthetic results for the tested laptop.
The burst fell between Docker resource samples, as the scorer permits.
All 100 request timings and both SQL snapshots were present. The restore
exercise used isolated databases in one local cluster. It establishes
logical recovery for this fixture. Phase 15 has not started.
