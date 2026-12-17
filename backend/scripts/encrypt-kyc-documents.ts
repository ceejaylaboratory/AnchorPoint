#!/usr/bin/env ts-node

import { config, hydrateEncryptedConfigSecrets } from '../src/config/env';
import {
  buildKeyManagementConfigFromEnv,
  initializeKeyManagement,
  validateKeyManagementConfig,
} from '../src/lib/key-management.service';
import {
  KYC_UPLOAD_DIR,
  encryptPlaintextDocuments,
  reencryptDocuments,
} from '../src/services/upload-store.service';

/**
 * KYC document encryption migration / key-rotation runbook script.
 *
 * Modes:
 *   encrypt  (default) - One-time migration: encrypts KYC documents that were
 *                        stored in plain text before encryption at rest was
 *                        introduced. Already-encrypted files are skipped, so
 *                        the script is safe to re-run.
 *   rotate             - Re-encrypts all existing encrypted documents with the
 *                        currently active key (e.g. after a key rotation).
 *                        Documents already encrypted with the active key are
 *                        skipped, so the script is safe to re-run.
 *
 * Key management configuration is validated before any work is performed:
 *   - AWS_KMS_KEY_ARN must be a valid KMS key ARN (or Vault credentials must
 *     be present when using the Vault/libosodium envelope fallback).
 *   - The active key ID must be resolvable and non-empty.
 *
 * Runbook notes:
 *   1. Provision the new key in KMS/Vault and grant the service role
 *      encrypt/decrypt permissions on both old and new keys.
 *   2. Update the environment (AWS_KMS_KEY_ARN / VAULT_* / key ID) to point at
 *      the new active key and deploy the configuration.
 *   3. Run `ts-node scripts/encrypt-kyc-documents.ts rotate [uploadDir]` to
 *      re-encrypt existing documents. The script is idempotent and can be
 *      re-run safely if interrupted.
 *   4. Verify with `ts-node scripts/encrypt-kyc-documents.ts encrypt [uploadDir]`
 *      that no plain-text documents remain.
 *   5. Only after all documents are re-encrypted, revoke decrypt permission on
 *      the old key (keep it for audit/retention as required).
 *
 * Usage:
 *   ts-node scripts/encrypt-kyc-documents.ts [encrypt|rotate] [uploadDir]
 */
async function main(): Promise<void> {
  await hydrateEncryptedConfigSecrets();

  const kmConfig = buildKeyManagementConfigFromEnv(config);
  if (!kmConfig) {
    throw new Error('Key management is not configured. Set AWS_KMS_KEY_ARN or Vault credentials.');
  }

  const validation = validateKeyManagementConfig(kmConfig);
  if (!validation.valid) {
    throw new Error(
      `Invalid key management configuration: ${validation.errors.join('; ')}`,
    );
  }

  initializeKeyManagement(kmConfig);

  const modeArg = process.argv[2];
  const mode = modeArg === 'rotate' ? 'rotate' : 'encrypt';
  const dir = (mode === 'rotate' ? process.argv[3] : process.argv[2]) ?? KYC_UPLOAD_DIR;

  if (mode === 'rotate') {
    const count = await reencryptDocuments(dir);
    console.log(`Re-encrypted ${count} KYC document(s) with the active key in ${dir}`);
  } else {
    const count = await encryptPlaintextDocuments(dir);
    console.log(`Encrypted ${count} plain-text KYC document(s) in ${dir}`);
  }
}

main().catch((error) => {
  console.error('KYC document encryption migration failed:', error);
  process.exit(1);
});