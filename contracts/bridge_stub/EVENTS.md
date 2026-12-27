# Bridge Stub Events

| Topic | Data | Emitted when |
| --- | --- | --- |
| `br_init` | `(admin, bridge_token, relayer, relayer_key)` | The bridge stub is initialized. |
| `br_burn` | Destination recipient (user, amount, destination chain are topics) | Tokens are burned for an outbound bridge transfer. |
| `br_mint` | Nonce (recipient, amount, source chain are topics) | A relayer mints an inbound bridge transfer. |
| `br_relay` | `(new_relayer, new_relayer_key)` (admin is a topic) | The admin changes the relayer address and key. |
| `br_pause` | Admin address (topic), empty data | The admin pauses bridge burns and mints. |
| `br_unpaus` | Admin address (topic), empty data | The admin resumes bridge operations. |

The backend event indexer records these transitions in `ContractEvent` and
exports the contract pause metrics described in the
[emergency-pause runbook](../../docs/CONTRACT_EMERGENCY_PAUSE_RUNBOOK.md).
