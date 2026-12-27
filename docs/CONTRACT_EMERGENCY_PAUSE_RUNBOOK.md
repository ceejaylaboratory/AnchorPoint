# Contract Emergency-Pause Runbook

Use this playbook when a contract exploit, key compromise, abnormal asset
movement, oracle failure, or `SorobanContractPaused` alert requires emergency
response. A pause blocks only the operations protected by that contract's
pause guard; it does not recover funds or stop other contracts.

## Escalation contacts

Fill in and verify these contacts before production launch. Do not put private
keys, recovery phrases, or personal contact details in this document.

| Role | Primary | Backup |
| --- | --- | --- |
| On-call incident commander | `[TEAM/ON-CALL ALIAS]` | `[BACKUP ALIAS]` |
| Contract pause key holder / multisig | `[MULTISIG OR KEY-HOLDER ALIAS]` | `[BACKUP SIGNER ALIAS]` |
| Security incident lead | `[SECURITY ALIAS]` | `[BACKUP SECURITY ALIAS]` |
| Communications / customer support | `[COMMS ALIAS]` | `[BACKUP COMMS ALIAS]` |

Escalate suspected key compromise or active fund loss immediately to the
security incident lead and incident commander. Use the private reporting
channel in [SECURITY.md](../SECURITY.md), not a public issue.

## Pause procedure

1. Open an incident record and notify the incident commander, security lead,
   and authorized contract signers. Record UTC time, network, contract IDs,
   alert evidence, transaction hashes, and the observed impact. Do not copy
   secrets or signing material into the record.
2. Confirm the affected network and deployed contract ID from the approved
   deployment inventory. Check the Soroban RPC/Horizon health and the
   triggering transactions. If uncertain and an authorized pause is available,
   prefer pausing the narrowest affected contract; coordinate protocol-wide
   action with the incident commander.
3. Have an authorized signer or configured multisig invoke the contract's
   documented pause entry point using the approved Stellar CLI identity/HSM.
   For the core `AnchorPointContract`, the invocation shape is:

   ```bash
   stellar contract invoke \
     --id "$CONTRACT_ID" \
     --source-account "$ADMIN_ACCOUNT" \
     --network "$STELLAR_NETWORK" \
     -- pause --admin "$ADMIN_ADDRESS"
   ```

   Set these values from the deployment inventory and local non-secret
   configuration. Never pass a private key, secret seed, or token on the
   command line. Contract ABIs differ: use the deployment's reviewed command
   for other contracts. The circuit breaker uses `trip` with a pause tier and
   requires its own authorized caller; its unpause is timelocked.
4. Verify the transaction succeeded and query the contract's read-only pause
   status (`is_paused` where exposed). Confirm the paused scope and document
   the transaction hash and ledger.
5. Confirm the backend event indexer stored the pause event in `ContractEvent`
   and that Prometheus exposes `anchorpoint_contract_paused{contract_id="<id>"} 1`.
   The `SorobanContractPaused` alert should fire. If either check is missing,
   use the on-chain status as authoritative and escalate an indexer/monitoring
   incident separately.
6. Notify affected operators and customer support using the incident
   communication plan. State what is paused, what remains available, and when
   the next update will be provided. Do not speculate about attribution or
   impact before verification.

## Monitor and investigate

- Alert on `anchorpoint_contract_paused == 1`; review
  `anchorpoint_contract_pause_transitions_total` for pause/unpause history.
- Inspect indexed raw events by contract ID, ledger, and transaction hash.
  Soroban RPC history is the source of truth; metrics are an operational
  signal, not an audit record.
- The pause gauge is the event indexer's last observed state and is in-memory.
  After a backend/indexer restart or RPC lag, verify state directly on-chain;
  do not interpret an absent or zero gauge as proof that a contract is safe.
- Check signer/multisig activity, deployment and upgrade events, oracle
  freshness, transaction outcomes, and related contracts. Preserve relevant
  logs and ledger/transaction references for the incident review.

## Unpause and recovery

1. Keep the contract paused until the security lead and incident commander
   confirm the root cause is contained, affected keys are rotated if needed,
   and a reviewed remediation or mitigation is deployed.
2. Run regression tests and verify the remediation on the appropriate
   non-production network. Confirm dependent services, indexers, and alert
   routes are healthy.
3. Obtain the required signer/multisig approvals. Invoke the reviewed
   contract-specific unpause operation; observe any circuit-breaker timelock.
4. Verify the transaction and read-only state on-chain. Confirm an indexed
   unpause event and `anchorpoint_contract_paused{contract_id="<id>"} 0`.
   Keep heightened monitoring enabled and confirm normal operations before
   ending the incident.
5. Publish an incident summary through the approved communications channel,
   record follow-up actions, and schedule a review of the runbook and key
   access list.
