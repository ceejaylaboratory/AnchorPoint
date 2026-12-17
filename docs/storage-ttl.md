# Contract Storage TTL

Soroban archives a storage entry once its time to live (TTL, counted in
ledgers) runs out. An archived instance makes the whole contract unusable
until it is restored, and an archived persistent entry cannot be read or
written until it is restored. AnchorPoint contracts therefore extend TTLs as
part of normal operation.

## Policy

All root-workspace contracts use the shared helpers in
[`src/utils/storage.rs`](../src/utils/storage.rs) instead of calling
`extend_ttl` inline:

| Constant | Ledgers | About |
| --- | --- | --- |
| `LEDGERS_PER_DAY` | 17,280 | one day at ~5 s per ledger |
| `TTL_THRESHOLD` | 120,960 | 7 days |
| `TTL_EXTENSION` | 518,400 | 30 days |

When an entry has fewer than `TTL_THRESHOLD` ledgers left, a write extends it
so it lives `TTL_EXTENSION` ledgers from the current ledger. Entries above the
threshold are left alone, so routine calls do not pay rent for an extension
they do not need. Entries whose lifetime is part of the contract's logic (a
replay window, a lock timeout) use the `*_with` variants with an explicit
`(threshold, extend_to)`.

Assumptions:

- About 5 seconds per ledger. Slower ledgers make the real-time windows
  longer, never shorter.
- The network's `max_entry_ttl` is at least `TTL_EXTENSION`.
- Reads (`is_paused`, `is_contract_paused`, getters) do not extend TTLs,
  so a query never pays rent; only state-changing calls do.

## Security registry

`src/security_registry` holds the pause state every other contract consults:

| Entry | Storage | Extended by |
| --- | --- | --- |
| `SuperAdmin`, `PendingAdmin`, `IsPaused`, `PauseFlags` | instance | `initialize`, `propose_admin`, `accept_admin`, `cancel_admin_proposal`, `pause`, `unpause`, `set_pause_flags` |
| `ContractPaused(contract)` | persistent | `pause_contract` / `unpause_contract` for that contract (they also extend the instance) |

The tests in `src/security_registry/lib.rs` age a per-contract pause flag to
just below `TTL_THRESHOLD` with `env.ledger().with_mut`, check that it is
still readable, and check that the next write extends it back to
`TTL_EXTENSION`.

## Operational guidance

- A contract that sees no state-changing calls for `TTL_EXTENSION` ledgers
  (about 30 days) is archived. A write only extends an entry once fewer than
  `TTL_THRESHOLD` ledgers (7 days) remain, so for a registry that is expected
  to stay idle, re-send its current state (for example `pause_contract` for a
  contract that is already paused) between day 23 and day 30 after the last
  extension, or extend the TTL directly with the Stellar CLI:
  ```bash
  stellar contract extend --id <contract_id> --ledgers-to-extend 518400 --durability persistent --source <account>
  ```
- Monitor the remaining TTL of the instance and of each critical persistent
  key, and alert well before `TTL_THRESHOLD` (7 days).
- If an entry was archived anyway, restore it with
  `stellar contract restore` before retrying the failed call.
