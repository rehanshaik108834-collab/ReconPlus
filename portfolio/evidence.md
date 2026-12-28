# What the measurements establish

## Backend workload · 17 December 2026

The [original run report](../docs/reliability/phase-14.5.md) and [machine-readable results](../docs/reliability/phase-14.5.json) describe a synthetic local workload on an Intel Core i5-13450HX with Docker assigned 16 logical CPUs and 7.61 GiB. PostgreSQL durability settings remained enabled. A p95 of 8.83 ms means 95% of measured admissions took at most that long. Admission ends before settlement.

| Workload                      | Observation                                                                                                                            |
| ----------------------------- | -------------------------------------------------------------------------------------------------------------------------------------- |
| 25 requests/s for ten minutes | 15,000 admitted. Admission p95 8.83 ms, webhook p95 5.07 ms, capture-to-journal p95 75 ms.                                             |
| 100 overlapping requests      | Admission p95 158.76 ms. The burst fell between Docker resource samples.                                                               |
| Replay and recovery           | 1,000 signed retries created zero additional receipts or journals. All 20 deliberately dropped confirmations recovered within 60.99 s. |
| Restoration                   | Six logical databases restored and verified with replay in 22.32 s on one cluster. This does not measure regional disaster recovery.   |

These measurements predate the visitor sandbox. They do not predict public throughput, simultaneous visitors or a service-level guarantee.

## Hosted demo · 28 December 2026

Private staging used one Google Cloud E2 standard 2 VM with 2 vCPUs, 8 GiB RAM and a 30 GB disk. An interrupted tunnel required a fresh run. Two guided sessions and one guided session with simulator activity passed. Resets took 43.298, 44.638 and 63.795 seconds. Six simultaneous arrivals while occupied produced three queue positions and three rate-limit responses. Twelve anonymous dashboard reads returned HTTP 401. This small test exercises the single-slot policy.

A separate temporary HTTPS launch passed signed-out entry, waiting, isolation, payment recovery, correction, rerun, reset and fresh handover. The recording uses accelerated recovery and cuts waiting time. Its duration is not a performance measurement. No production customers, real funds or permanent hosting are implied.
