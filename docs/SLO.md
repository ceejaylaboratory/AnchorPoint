# Service Level Objectives (SLOs)

This document defines the production Service Level Objectives (SLOs) for the platform, how they are measured, the error budgets derived from them, and how alerts map to each objective.

Related documents:
- [Incident Response Runbook](./INCIDENT_RESPONSE_RUNBOOK.md)
- [Documentation Index](./README.md)

## Overview

An SLO is a target level of reliability for a service, measured over a defined window. Each SLO is expressed as a Service Level Indicator (SLI) — a precise, measurable quantity — plus a target and a measurement window. The gap between the target and 100% is the **error budget**: the amount of unreliability we are allowed to spend in a window before the objective is violated.

SLOs are reviewed quarterly. Changes require sign-off from the service owner and the on-call lead.

## SLO Summary

| ID | SLO | SLI | Target | Window | Error budget |
|----|-----|-----|--------|--------|--------------|
| SLO-1 | API availability | Proportion of non-5xx responses to valid requests | 99.9% | Rolling 30 days | 43m 12s of downtime / 30d |
| SLO-2 | API latency | Proportion of requests served under threshold | 99% < 500ms (p99), 95% < 200ms (p95) | Rolling 30 days | 1% of requests may exceed 500ms |
| SLO-3 | Transaction success rate | Proportion of submitted transactions that reach a confirmed/final state | 99.5% | Rolling 30 days | 0.5% of transactions may fail |
| SLO-4 | Queue lag | Proportion of time the processing queue lag stays under threshold | 99% of minutes with lag < 60s | Rolling 7 days | ~100 minutes / 7d above threshold |

## SLO-1: API Availability

**Definition.** The API is considered available for a request when the server returns a non-5xx response within the request timeout. Client errors (4xx) are excluded from the numerator and denominator, except 429 (rate limiting), which is counted as available because it is an intentional, healthy response.

**SLI formula.**

```
availability = (total_valid_requests - server_error_requests) / total_valid_requests
```

Where `server_error_requests` counts responses with status 500–599 and requests that time out at the gateway.

**Target.** 99.9% over a rolling 30-day window.

**Error budget.** 0.1% of requests, equivalent to approximately 43 minutes of full outage per 30 days.

**Measurement.** Computed from gateway access logs and the API metrics pipeline (`http_requests_by_status_class_total` by status class). Evaluated continuously; the rolling window is recomputed every 5 minutes.

**Exclusions.** Planned maintenance announced at least 48 hours in advance and performed within a declared maintenance window does not count against the budget. Dependency outages that are fully mitigated by graceful degradation (e.g., cached responses) do not count as unavailability.

## SLO-2: API Latency

**Definition.** Latency is measured server-side from request receipt at the gateway to response completion, excluding client network time.

**SLI formula.**

```
latency_ok = count(requests with duration < 500ms) / count(all requests)
```

**Targets.**
- p99 latency < 500ms for 99% of 5-minute buckets over a rolling 30-day window.
- p95 latency < 200ms for 95% of 5-minute buckets over a rolling 30-day window.

**Error budget.** 1% of requests may exceed the 500ms threshold; 5% may exceed the 200ms threshold.

**Measurement.** Histogram metric `http_request_duration_seconds` recorded at the gateway, aggregated into 5-minute buckets. Percentiles are computed per bucket and then evaluated against the target over the rolling window.

**Exclusions.** Requests to health-check and metrics endpoints are excluded. Long-running streaming or export endpoints have separate, documented thresholds and are excluded from this SLO.

## SLO-3: Transaction Success Rate

**Definition.** A transaction is any user-initiated state-changing operation submitted through the API (e.g., a transfer, order, or write). It is considered successful when it reaches a confirmed/final state within the expected confirmation window.

**SLI formula.**

```
tx_success_rate = confirmed_transactions / submitted_transactions
```

**Target.** 99.5% over a rolling 30-day window.

**Error budget.** 0.5% of submitted transactions may fail or remain unconfirmed beyond the confirmation window.

**Measurement.** Derived from the transaction ledger and event stream: each submitted transaction is correlated with its terminal state (confirmed, failed, or timed out). Transactions still pending at the end of the confirmation window are counted as failures for the SLI.

**Exclusions.** Transactions rejected at validation with a 4xx client error (e.g., insufficient funds, malformed input) are excluded — these are expected business outcomes, not reliability failures. Duplicate submissions deduplicated by idempotency key are counted once.

## SLO-4: Queue Lag

**Definition.** Queue lag is the age of the oldest unprocessed message in the primary processing queue, measured in seconds. It reflects how far behind real time the asynchronous processing pipeline is.

**SLI formula.**

```
queue_lag_ok = count(minutes with max_lag < 60s) / count(all minutes in window)
```

**Target.** 99% of minutes in a rolling 7-day window have queue lag below 60 seconds.

**Error budget.** Approximately 100 minutes per 7 days above the 60-second threshold.

**Measurement.** A background sampler records the maximum observed lag once per minute from the queue broker's consumer-group offset lag and message timestamps. The sampler emits `queue_lag_seconds` as a gauge.

**Exclusions.** Scheduled bulk-import jobs that are explicitly routed to a separate, lower-priority queue are excluded. Maintenance windows declared in advance are excluded.

## Error Budget Policy

Error budgets govern how much risk we can take and when we must slow down.

- **Budget healthy (> 50% remaining):** Normal release cadence. Feature work proceeds.
- **Budget warning (25–50% remaining):** Release reviews include an explicit reliability check. Non-critical changes to the affected service require an extra reviewer.
- **Budget exhausted (< 25% remaining or violated):** Feature releases to the affected service are frozen until the budget recovers or a remediation plan is approved by the service owner. Reliability work takes priority. An incident review is required if the budget was exhausted by a single incident.

Budget status is reported weekly in the reliability review and surfaced on the SLO dashboard.

## Alert-to-SLO Mapping

Every production alert must reference the SLO it protects. Alerts are defined as burn-rate alerts: they fire when the error budget is being consumed faster than sustainable, rather than on raw instantaneous thresholds.

| Alert | SLO | Condition | Severity | Runbook |
|-------|-----|-----------|----------|---------|
| `APIHighErrorRate` | SLO-1 | 5xx rate > 5% over 5m (fast burn) | SEV2 | [Runbook §API Outage](./INCIDENT_RESPONSE_RUNBOOK.md#api-outage) |
| `APIAvailabilityBudgetBurn` | SLO-1 | 14.4x burn rate over 1h (2% budget in 1h) | SEV3 | [Runbook §API Outage](./INCIDENT_RESPONSE_RUNBOOK.md#api-outage) |
| `APILatencyP99High` | SLO-2 | p99 > 500ms for 10m | SEV3 | [Runbook §Latency Degradation](./INCIDENT_RESPONSE_RUNBOOK.md#latency-degradation) |
| `APILatencyBudgetBurn` | SLO-2 | 6x burn rate over 6h | SEV4 | [Runbook §Latency Degradation](./INCIDENT_RESPONSE_RUNBOOK.md#latency-degradation) |
| `TransactionSuccessRateLow` | SLO-3 | success rate < 99% over 15m | SEV2 | [Runbook §Transaction Failures](./INCIDENT_RESPONSE_RUNBOOK.md#transaction-failures) |
| `TransactionBudgetBurn` | SLO-3 | 6x burn rate over 6h | SEV3 | [Runbook §Transaction Failures](./INCIDENT_RESPONSE_RUNBOOK.md#transaction-failures) |
| `QueueLagHigh` | SLO-4 | lag > 60s for 5m | SEV3 | [Runbook §Queue Backlog](./INCIDENT_RESPONSE_RUNBOOK.md#queue-backlog) |
| `QueueLagCritical` | SLO-4 | lag > 300s for 5m | SEV2 | [Runbook §Queue Backlog](./INCIDENT_RESPONSE_RUNBOOK.md#queue-backlog) |
| `QueueLagBudgetBurn` | SLO-4 | 10x burn rate over 1h | SEV4 | [Runbook §Queue Backlog](./INCIDENT_RESPONSE_RUNBOOK.md#queue-backlog) |

### Burn-rate reference

Burn rate is the ratio of the observed error rate to the error rate the SLO allows. For a 99.9% SLO, the allowed error rate is 0.1%; an observed error rate of 1.44% is a 14.4x burn rate, which would exhaust the 30-day budget in roughly 2 days if sustained.

| Burn rate | Budget consumed | Typical window | Alert severity |
|-----------|-----------------|----------------|----------------|
| 14.4x | 2% in 1h | 1h / 5m | SEV2 |
| 6x | 5% in 6h | 6h / 30m | SEV3 |
| 1x | 100% in 30d | 3d | SEV4 (ticket) |

## Ownership and Review

- **Service owners** are accountable for each SLO and for keeping the SLI measurement accurate.
- **On-call engineers** are responsible for responding to SLO burn-rate alerts per the [Incident Response Runbook](./INCIDENT_RESPONSE_RUNBOOK.md).
- **Reliability review** occurs weekly; SLO targets and error budgets are reviewed quarterly.
- Any alert that does not map to an SLO must be justified in the alert definition or removed.