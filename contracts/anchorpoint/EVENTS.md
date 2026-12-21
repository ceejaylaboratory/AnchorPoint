# AnchorPoint Contract Events

| Topic | Data | Emitted when |
| --- | --- | --- |
| `paused` | Admin address | The admin pauses value-transfer and state-mutation entry points. |
| `unpaused` | Admin address | The admin resumes normal operation. |

The backend Soroban event indexer persists these events and updates the
`anchorpoint_contract_paused` and
`anchorpoint_contract_pause_transitions_total` Prometheus metrics.
See the [emergency-pause runbook](../../docs/CONTRACT_EMERGENCY_PAUSE_RUNBOOK.md).
