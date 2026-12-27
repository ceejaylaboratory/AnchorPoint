import {
  buildKeyManagementConfigFromEnv,
  getKeyManagementService,
  initializeKeyManagement,
} from '../lib/key-management.service';
import { redis as cache } from '../lib/redis';
import {
  KeyManagementError,
  KeyManagementErrorType,
  KeyRotationResult,
} from '../lib/key-management.types';
import { config } from '../config/env';
import { randomBytes } from 'node:crypto';
import { storePreviousJwtSecret } from '../lib/jwt-key-state';
import configService from './config.service';
import { reencryptStoredDocuments } from './upload-store.service';
import logger from '../utils/logger';
import { adminAuditService, systemActor } from './admin-audit.service';

const HOT_WALLET_KEYS_CACHE_KEY = 'hot_wallet_keys';

export interface JwtKeyRotationResult {
  rotated: true;
  rotatedAt: string;
  gracePeriodSeconds: number;
  previousKeyRetained: boolean;
}

/**
 * Service for automated encryption key rotation.
 * Delegates to the configured vault/KMS backend without exposing key material.
 */
export class KeyRotationService {
  private initialized = false;

  /**
   * Initialize the key management backend from environment configuration.
   */
  ensureInitialized(): void {
    if (this.initialized) {
      return;
    }

    const keyConfig = buildKeyManagementConfigFromEnv(config);
    if (!keyConfig) {
      throw new KeyManagementError(
        KeyManagementErrorType.INVALID_CONFIG,
        'Key management is not configured. Set AWS_KMS_KEY_ARN or Vault credentials.'
      );
    }

    initializeKeyManagement(keyConfig);
    this.initialized = true;
  }

  /**
   * Run a key rotation cycle: health check, then rotate at the backend.
   */
  async rotateKeys(): Promise<KeyRotationResult> {
    this.ensureInitialized();

    const keyManagementService = getKeyManagementService();
    const healthy = await keyManagementService.isHealthy();

    if (!healthy) {
      throw new KeyManagementError(
        KeyManagementErrorType.VAULT_UNAVAILABLE,
        'Key management backend is unavailable; skipping rotation'
      );
    }

    logger.info('Starting automated key rotation');
    const result = await keyManagementService.rotateEncryptionKey();
    await adminAuditService.recordConfigChange({
      action: 'ENCRYPTION_KEY_ROTATE',
      actor: systemActor('key-rotation'),
      targetEntity: 'encryption_key',
      metadata: { backend: result.backend, rotated: result.rotated, keyVersion: result.keyVersion },
    });

    await cache.del(HOT_WALLET_KEYS_CACHE_KEY);
    this.refreshKeyMaterialInMemory();

    // Rotation drill checklist step: re-encrypt all stored KYC/PII documents
    // with the new key version so no rows remain bound to the retired key.
    const reencryptedDocuments = await reencryptStoredDocuments();
    logger.info('Re-encrypted stored KYC documents after key rotation', {
      count: reencryptedDocuments,
    });

    logger.info('Automated key rotation completed', {
      backend: result.backend,
      rotated: result.rotated,
      keyVersion: result.keyVersion,
    });

    return result;
  }

  /**
   * Rotate the JWT signing key while keeping the previous key verifiable for
   * the configured grace period. New tokens are always signed with the new
   * primary secret (#1580).
   *
   * Rotation drill checklist step: run this after the encryption key rotation
   * and verify that tokens issued before rotation still validate until the
   * grace period expires, then confirm the previous secret is purged.
   */
  async rotateJwtSigningKey(): Promise<JwtKeyRotationResult> {
    const currentSettings = configService.getConfig();
    const currentSecret = currentSettings.JWT_SECRET;
    const nextSecret = randomBytes(32).toString('hex');
    const gracePeriodSeconds = config.JWT_ROTATION_GRACE_PERIOD_SECONDS;

    if (!nextSecret || nextSecret === currentSecret) {
      throw new Error('Failed to generate a new JWT signing key');
    }

    await storePreviousJwtSecret(currentSecret, gracePeriodSeconds);
    const actor = systemActor('key-rotation');
    await configService.updateConfig({ ...currentSettings, JWT_SECRET: nextSecret }, actor);
    await adminAuditService.recordConfigChange({
      action: 'JWT_KEY_ROTATE',
      actor,
      targetEntity: 'jwt_signing_key',
      metadata: { gracePeriodSeconds },
    });

    logger.info('JWT signing key rotated', {
      grace_period_seconds: gracePeriodSeconds,
      previous_key_retained: gracePeriodSeconds > 0,
    });

    return {
      rotated: true,
      rotatedAt: new Date().toISOString(),
      gracePeriodSeconds,
      previousKeyRetained: gracePeriodSeconds > 0,
    };
  }

  private refreshKeyMaterialInMemory(): void {
    const keyConfig = buildKeyManagementConfigFromEnv(config);
    if (!keyConfig) {
      throw new KeyManagementError(
        KeyManagementErrorType.INVALID_CONFIG,
        'Key management is not configured. Set AWS_KMS_KEY_ARN or Vault credentials.'
      );
    }

    initializeKeyManagement(keyConfig);
  }
}
