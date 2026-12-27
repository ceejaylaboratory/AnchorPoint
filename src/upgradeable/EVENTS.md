# Upgradeable Contract Events

| Topic | Data | Emitted when |
| --- | --- | --- |
| `sec_reg` | Registry address | A security registry is configured. |
| `upg_init` | `(admin_list, initial_schema_version)` | The contract is initialized. |
| `upgrade/proposed` | `(admin, wasm_hash)` | An administrator proposes an upgrade with a validated WASM hash. |
| `upgrade/approved` | `(admin, approval_count)` | An administrator approves the pending upgrade. Reaching 3 approvals executes it only once `UPGRADE_TIMELOCK_SECONDS` (48 h) have passed since the proposal; otherwise it waits for `execute_approved_upgrade`. |
| `upgrade/executed` | `(old_version, new_version, previous_hash, new_hash)` | The quorum is reached and the WASM swap runs. |
| `schema/migrated` | `(old_schema_version, new_schema_version)` | The upgrade declares a higher schema version. |
| `upgrade/cancelled`, `admin/replaced` | Proposal/admin identifiers | A proposal is cancelled or an administrator is replaced. |
