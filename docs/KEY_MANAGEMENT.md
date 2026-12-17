# Key Management

This document describes how Stellar keys are classified, stored, accessed, and rotated for this project. Key compromise is catastrophic for anchors: a leaked signing key can authorize fraudulent transactions, a leaked distribution key can drain funds, and a leaked admin or contract admin key can take over contract governance. Treat every private key as a production secret.

## 1. Key Types

| Key type | Purpose | Where it lives | Who can use it | Rotation cadence |
| --- | --- | --- | --- | --- |
| **Signing key** | Signs Stellar transactions and SEP-10/SEP-12 authentication challenges on behalf of the anchor. | HSM / KMS / secrets manager; loaded into the signing service at runtime. | Signing service only (least privilege). | Scheduled (e.g. every 90 days) and immediately on suspected compromise. |
| **Distribution key** | Holds and distributes asset balances (hot wallet). | KMS / secrets manager; loaded into the distribution service. | Distribution service only. | Scheduled (e.g. every 30–90 days) and immediately on suspected compromise. |
| **Admin key** | Administrative operations on the anchor account (e.g. setting thresholds, adding signers, configuring assets). | Offline / hardware wallet or KMS with strict IAM. | Operations staff with break-glass approval. | Rarely; rotate on staff changes or suspicion. |
| **Contract admin key** | Admin authority for Soroban contracts (upgrades, parameter changes, pausing). | Hardware wallet / KMS with multi-party approval. | Contract governance signers only. | On staff changes, contract upgrades, or suspicion. |

Additional rules:

- Never reuse a key across roles. A signing key must not be a distribution key, and an admin key must not be a contract admin key.
- Use separate keys per environment (development, staging, production). Development keys must never hold real value.
- Prefer multisig / threshold configurations for admin and contract admin accounts so no single key can act alone.

## 2. Storage

- **Production private keys** must be stored in a managed secret store (HSM, cloud KMS, or a secrets manager with audit logging and access policies). They must never be written to disk in plaintext, committed to git, or placed in container images.
- **Environment files** (`.env`, `.env.example`, CI variables, deployment manifests) must contain only placeholders or references to secret names — never real secret values. See the "No private keys in the repo" section below.
- **Backups** of key material must be encrypted at rest and access-controlled with the same rigor as the primary copy.
- **Public keys** (account IDs, `G...` addresses) are not secret and may appear in configuration and documentation.

## 3. Access Controls

- Apply least privilege: each service identity can read only the key(s) it needs.
- Require MFA and approval workflows for admin and contract admin key usage.
- Enable audit logging on the secret store and review access logs regularly.
- Restrict who can modify IAM policies or secret-store permissions.
- Revoke access immediately when a team member leaves or a role changes.
- Separate duties: the person who can deploy code should not also be the sole holder of admin keys.

## 4. Rotation Procedures

Rotation is handled by the existing key rotation service and worker. The service orchestrates the rotation lifecycle (generate/register new key, update account signers, verify, retire old key), and the worker executes the scheduled and on-demand rotation jobs.

High-level steps for rotating a key:

1. **Prepare**: confirm the new key will be generated and stored in the approved secret store; confirm the old key is still valid and the account has the expected signer configuration.
2. **Generate / register**: create the new key pair in the secret store and register the new public key as a signer on the relevant Stellar account (or contract admin authority).
3. **Update configuration**: point the service at the new secret reference (not a literal key) and deploy the change.
4. **Verify**: confirm the service can sign with the new key and that transactions succeed. Confirm the new signer is active on-chain.
5. **Retire old key**: remove the old signer from the account (respecting thresholds) and disable/delete the old secret in the secret store.
6. **Record**: log the rotation (who, when, which key type, old/new public keys) in the operations log.

For **emergency rotation** (suspected compromise):

1. Immediately disable the compromised key's access in the secret store.
2. Add a replacement signer and remove the compromised signer from the account as fast as thresholds allow.
3. Move any funds at risk if the distribution key is compromised.
4. Rotate any other keys that may have been exposed.
5. Perform a post-incident review.

## 5. Rotation Drill Checklist

Run this drill periodically (at least quarterly) and after any change to the rotation service or worker. Use a non-production account or a dedicated drill account.

- [ ] Drill owner and participants identified; drill account and keys prepared.
- [ ] Confirm the key rotation service and worker are running and healthy.
- [ ] Trigger a rotation for the target key type (signing, distribution, admin, or contract admin).
- [ ] Verify the new key is generated and stored in the secret store (not in logs or files).
- [ ] Verify the new public key is registered as a signer on the account / contract admin authority.
- [ ] Verify the service signs successfully with the new key (test transaction / auth challenge).
- [ ] Verify the old signer is removed and the old secret is disabled/deleted.
- [ ] Verify thresholds and multisig configuration remain correct after rotation.
- [ ] Confirm audit logs captured the rotation events.
- [ ] Record drill results, timing, and any issues found; file follow-up tickets.
- [ ] Confirm no private keys were exposed in logs, CI output, or the repository during the drill.

## 6. No Private Keys in the Repo or Env Examples

- Private keys (Stellar secret seeds beginning with `S`, raw hex secrets, or any key material) must **never** be committed to the repository, including in `.env.example`, sample configs, tests, fixtures, or documentation.
- Environment examples must use placeholders or secret references, for example:

  ```dotenv
  # Reference a secret in the secret store — do not put the key here.
  SIGNING_KEY_SECRET_REF=secret://stellar/prod/signing-key
  DISTRIBUTION_KEY_SECRET_REF=secret://stellar/prod/distribution-key
  ADMIN_KEY_SECRET_REF=secret://stellar/prod/admin-key
  CONTRACT_ADMIN_KEY_SECRET_REF=secret://stellar/prod/contract-admin-key
  ```

- Secret scanning in CI must cover Stellar key patterns (e.g. `S[A-Z2-7]{55}` secret seeds and related key material) in addition to standard secret detectors. Any finding must be treated as a potential compromise and handled via the emergency rotation procedure.
- If a private key is ever accidentally committed, treat it as compromised: rotate it immediately and purge it from history.

## 7. References

- Key rotation service and worker: see the key rotation service and worker modules in this repository for the implementation of scheduled and on-demand rotation.
- Secret scanning configuration: see the repository's secret scanning / CI configuration for the key patterns covered.
- Stellar key format reference: Stellar secret seeds are StrKey-encoded and begin with `S`; public account IDs begin with `G`.