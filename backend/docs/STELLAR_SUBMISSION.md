# Stellar transaction submission

All transactions are sent through `StellarSubmissionService`
(`src/services/stellar-submission.service.ts`). Do not call
`server.submitTransaction()` directly: it bypasses per-account serialization.

- `submitBuilt()`: for accounts we hold keys for. Loads the account, builds,
  signs and submits under one lock.
- `submitSigned()`: for envelopes signed elsewhere, which cannot be rebuilt.

## Guarantees

| Situation | Behaviour |
| --- | --- |
| Concurrent submissions, same account | Serialized by the Redis lock `stellar:submit:lock:<account>`, extended while a submission runs |
| Lock not obtained within 60s, or Redis down | `AccountLockError`; nothing is submitted (fails closed) |
| `tx_bad_seq`, `submitBuilt` | Reload the sequence, rebuild, retry with exponential backoff and jitter (5 attempts) |
| `tx_bad_seq`, `submitSigned` | Success if the hash is already on the ledger; same envelope retried if its sequence is still in the future; otherwise rejected |
| Timeout, 5xx or dropped connection | Look up the hash and resend the identical envelope. Never re-signed |
| Outcome still not established | `SubmissionOutcomeUnknownError` with the transaction hash |

After `SubmissionOutcomeUnknownError` (`OUTCOME_UNKNOWN` from batch payments),
look the hash up on the network before paying again. Resubmitting the same
signed envelope is always safe; signing a new transaction is not.

The lock is held until Horizon responds, usually once the transaction is in a
ledger, so one account submits roughly one transaction per ledger (about 5s).
Batch payments to raise throughput.

## Metrics

| Metric | Labels |
| --- | --- |
| `stellar_sequence_conflicts_total` | `flow` |
| `stellar_submission_retries_total` | `flow`, `reason` |
| `stellar_submission_unknown_total` | `flow` (alert on any increase) |
| `stellar_account_lock_total` | `outcome`: `acquired`, `timeout`, `unavailable`, `lost` |
| `stellar_account_lock_wait_seconds` | `outcome` |

Account IDs and hashes are in the logs rather than in labels.

## Tests

`stellar-submission.service.test.ts` runs its contention suite against an
in-memory lock store, and also against a real Redis when `REDIS_URL` is set.
