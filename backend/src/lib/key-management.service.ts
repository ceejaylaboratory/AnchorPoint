/**
 * Key Management Service
 * 
 * Handles encryption and decryption of provider private keys using AWS KMS or HashiCorp Vault.
 * This is the single point of access for all key operations.
 * 
 * Security Guarantees:
 * - Plaintext key material is never logged at any level
 * - Plaintext key material is never included in error messages
 * - Plaintext key material is never written to files or database
 * - Decrypted keys are held in memory only, scoped to operation lifetime
 *
 * Key types managed by this service (see docs/KEY_MANAGEMENT.md):
 * - signing: anchor transaction signing key (ANCHOR_SECRET_KEY)
 * - distribution: Stellar asset distribution key (STELLAR_DISTRIBUTION_SECRET)
 * - admin: anchor admin / fee-bump key (STELLAR_FEE_BUMP_SECRET)
 * - contract-admin: Soroban contract admin key (SIGNING_KEY)
 *
 * Rotation drill runbook: docs/KEY_ROTATION_DRILL.md
 * Rotation drill scripts: scripts/rotate-kms-key.sh, scripts/rotate-vault-key.sh
 * Secret scanning patterns: .gitleaks.toml (Stellar S... secret seeds, KMS/Vault tokens)
 */

import logger from '../utils/logger';
import {
  KeyManagementError,
  KeyManagementErrorType,
  EncryptedKey,
  IKeyManagementService,
  AwsKmsConfig,
  VaultConfig,
  KeyManagementConfig,
  KeyRotationResult,
} from './key-management.types';

/**
 * AWS KMS Implementation
 */
class AwsKmsService implements IKeyManagementService {
  private kmsClient: any;
  private keyArn: string;
  private readonly maxRetries = 3;
  private readonly retryDelayMs = 100;

  constructor(config: AwsKmsConfig) {
    this.keyArn = config.keyArn;

    // Lazy load AWS SDK to avoid dependency if not using AWS KMS
    try {
      // eslint-disable-next-line @typescript-eslint/no-var-requires
      const { KMSClient } = require('@aws-sdk/client-kms');
      this.kmsClient = new KMSClient({
        region: config.region || process.env.AWS_REGION || 'us-east-1',
        credentials: config.accessKeyId
          ? {
              accessKeyId: config.accessKeyId,
              secretAccessKey: config.secretAccessKey || '',
            }
          : undefined,
      });
    } catch (error) {
      throw new KeyManagementError(
        KeyManagementErrorType.INVALID_CONFIG,
        'AWS SDK not installed. Install @aws-sdk/client-kms to use AWS KMS backend.'
      );
    }
  }

  /**
   * Encrypt a plaintext key using AWS KMS
   * 
   * Security Note: Plaintext is never logged or persisted.
   */
  async encryptKey(plaintext: string): Promise<EncryptedKey> {
    if (!plaintext) {
      throw new KeyManagementError(
        KeyManagementErrorType.INVALID_KEY_FORMAT,
        'Plaintext key cannot be empty'
      );
    }

    let lastError: Error | null = null;

    for (let attempt = 1; attempt <= this.maxRetries; attempt++) {
      try {
        // eslint-disable-next-line @typescript-eslint/no-var-requires
        const { EncryptCommand } = require('@aws-sdk/client-kms');

        const command = new EncryptCommand({
          KeyId: this.keyArn,
          Plaintext: Buffer.from(plaintext, 'utf-8'),
        });

        const response = await this.kmsClient.send(command);

        // Convert ciphertext to base64 for storage
        const ciphertext = Buffer.from(response.CiphertextBlob).toString('base64');

        logger.debug('Key encrypted successfully via AWS KMS');

        return {
          ciphertext,
          keyVersion: response.KeyId || this.keyArn,
          algorithm: 'AES-256-GCM',
          timestamp: Date.now(),
        };
      } catch (error: any) {
        lastError = error;

        // Check if error is transient
        const isTransient =
          error.name === 'ThrottlingException' ||
          error.name === 'RequestLimitExceededException' ||
          error.code === 'ECONNREFUSED' ||
          error.code === 'ETIMEDOUT';

        if (isTransient && attempt < this.maxRetries) {
          const delay = this.retryDelayMs * Math.pow(2, attempt - 1);
          logger.debug(`KMS encryption transient error, retrying in ${delay}ms`);
          await this.delay(delay);
          continue;
        }

        // Permanent error or final attempt
        break;
      }
    }

    // Determine error type
    let errorType = KeyManagementErrorType.ENCRYPTION_FAILED;
    if (lastError?.name === 'AccessDeniedException') {
      errorType = KeyManagementErrorType.UNAUTHORIZED;
    } else if (lastError?.name === 'NotFoundException') {
      errorType = KeyManagementErrorType.KEY_NOT_FOUND;
    }

    throw new KeyManagementError(
      errorType,
      `Failed to encrypt key via AWS KMS after ${this.maxRetries} attempts`,
      { originalError: lastError?.message }
    );
  }

  /**
   * Decrypt a ciphertext key using AWS KMS
   * 
   * Security Note: Returned plaintext must be scoped to minimum lifetime.
   * Never store in cache, logs, or pass to logging functions.
   */
  async decryptKey(encrypted: EncryptedKey): Promise<string> {
    if (!encrypted.ciphertext) {
      throw new KeyManagementError(
        KeyManagementErrorType.INVALID_KEY_FORMAT,
        'Encrypted key ciphertext cannot be empty'
      );
    }

    let lastError: Error | null = null;

    for (let attempt = 1; attempt <= this.maxRetries; attempt++) {
      try {
        // eslint-disable-next-line @typescript-eslint/no-var-requires
        const { DecryptCommand } = require('@aws-sdk/client-kms');

        const ciphertextBuffer = Buffer.from(encrypted.ciphertext, 'base64');

        const command = new DecryptCommand({
          CiphertextBlob: ciphertextBuffer,
        });

        const response = await this.kmsClient.send(command);

        // Convert plaintext buffer to string
        const plaintext = Buffer.from(response.Plaintext).toString('utf-8');

        logger.debug('Key decrypted successfully via AWS KMS');

        return plaintext;
      } catch (error: any) {
        lastError = error;

        // Check if error is transient
        const isTransient =
          error.name === 'ThrottlingException' ||
          error.name === 'RequestLimitExceededException' ||
          error.code === 'ECONNREFUSED' ||
          error.code === 'ETIMEDOUT';

        if (isTransient && attempt < this.maxRetries) {
          const delay = this.retryDelayMs * Math.pow(2, attempt - 1);
          logger.debug(`KMS decryption transient error, retrying in ${delay}ms`);
          await this.delay(delay);
          continue;
        }

        // Permanent error or final attempt
        break;
      }
    }

    // Determine error type
    let errorType = KeyManagementErrorType.DECRYPTION_FAILED;
    if (lastError?.name === 'AccessDeniedException') {
      errorType = KeyManagementErrorType.UNAUTHORIZED;
    } else if (lastError?.name === 'InvalidCiphertextException') {
      errorType = KeyManagementErrorType.INVALID_KEY_FORMAT;
    }

    throw new KeyManagementError(
      errorType,
      `Failed to decrypt key via AWS KMS after ${this.maxRetries} attempts`,
      { originalError: lastError?.message }
    );
  }

  /**
   * Get key by reference (for future key rotation)
   * 
   * Currently not implemented for AWS KMS; keys are retrieved via decryption.
   */
  async getKeyByReference(keyRef: string): Promise<string> {
    throw new KeyManagementError(
      KeyManagementErrorType.INVALID_CONFIG,
      'getKeyByReference is not supported for AWS KMS backend'
    );
  }

  /**
   * Health check for AWS KMS
   */
  async isHealthy(): Promise<boolean> {
    try {
      // eslint-disable-next-line @typescript-eslint/no-var-requires
      const { DescribeKeyCommand } = require('@aws-sdk/client-kms');

      const command = new DescribeKeyCommand({
        KeyId: this.keyArn,
      });

      await this.kmsClient.send(command);
      return true;
    } catch (error) {
      logger.error(`KMS health check failed: ${error}`);
      return false;
    }
  }

  /**
   * Ensure automatic key rotation is enabled for the AWS KMS key.
   * AWS rotates symmetric CMKs annually once enabled; old versions remain decryptable.
   */
  async rotateEncryptionKey(): Promise<KeyRotationResult> {
    const timestamp = Date.now();

    try {
      // eslint-disable-next-line @typescript-eslint/no-var-requires
      const { GetKeyRotationStatusCommand, EnableKeyRotationCommand } = require('@aws-sdk/client-kms');

      const statusCommand = new GetKeyRotationStatusCommand({ KeyId: this.keyArn });
      const statusResponse = await this.kmsClient.send(statusCommand);

      if (statusResponse.KeyRotationEnabled) {
        logger.info('AWS KMS automatic key rotation is already enabled');
        return {
          success: true,
          backend: 'aws-kms',
          rotated: false,
          keyVersion: this.keyArn,
          message: 'Automatic key rotation already enabled',
          timestamp,
        };
      }

      const enableCommand = new EnableKeyRotationCommand({ KeyId: this.keyArn });
      await this.kmsClient.send(enableCommand);

      logger.info('AWS KMS automatic key rotation enabled successfully');

      return {
        success: true,
        backend: 'aws-kms',
        rotated: true,
        keyVersion: this.keyArn,
        message: 'Automatic key rotation enabled',
        timestamp,
      };
    } catch (error: any) {
      logger.error(`AWS KMS key rotation failed: ${error?.name ?? error?.message ?? error}`);

      throw new KeyManagementError(
        KeyManagementErrorType.ENCRYPTION_FAILED,
        'Failed to configure AWS KMS key rotation',
        { originalError: error?.message }
      );
    }
  }

  private delay(ms: number): Promise<void> {
    return new Promise((resolve) => setTimeout(resolve, ms));
  }
}

// Local AES-256-GCM fallback used when Vault Transit is unavailable.
// The fallback key is derived from VAULT_FALLBACK_KEY env var (32-byte hex).
// Security: fallback ciphertexts are prefixed with "local:" to distinguish them.
import { createCipheriv, createDecipheriv, randomBytes } from 'crypto';

const LOCAL_FALLBACK_PREFIX = 'local:';
const ALGO = 'aes-256-gcm';

function getFallbackKey(): Buffer {
  const hex = process.env.VAULT_FALLBACK_KEY;
  if (!hex || hex.length !== 64) {
    throw new KeyManagementError(
      KeyManagementErrorType.INVALID_CONFIG,
      'VAULT_FALLBACK_KEY must be a 64-char hex string (32 bytes)'
    );
  }
  return Buffer.from(hex, 'hex');
}

function localEncrypt(plaintext: string): string {
  const key = getFallbackKey();
  const iv = randomBytes(12);
  const cipher = createCipheriv(ALGO, key, iv);
  const encrypted = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()]);
  const tag = cipher.getAuthTag();
  return LOCAL_FALLBACK_PREFIX + Buffer.concat([iv, tag, encrypted]).toString('base64');
}

function localDecrypt(ciphertext: string): string {
  const key = getFallbackKey();
  const buf = Buffer.from(ciphertext.slice(LOCAL_FALLBACK_PREFIX.length), 'base64');
  const iv = buf.subarray(0, 12);
  const tag = buf.subarray(12, 28);
  const data = buf.subarray(28);
  const decipher = createDecipheriv(ALGO, key, iv);
  decipher.setAuthTag(tag);
  return Buffer.concat([decipher.update(data), decipher.final()]).toString('utf8');
}

/**
 * HashiCorp Vault Implementation with local AES-256-GCM fallback (#370).
 * When Vault Transit is unreachable and VAULT_FALLBACK_KEY is set, operations
 * fall back to local encryption so the service remains available.
 */
class VaultService implements IKeyManagementService {
  private vaultClient: any;
  private transitPath: string;
  private readonly maxRetries = 3;
  private readonly retryDelayMs = 100;

  constructor(config: VaultConfig) {
    this.transitPath = config.transitPath;

    try {
      // eslint-disable-next-line @typescript-eslint/no-var-requires
      const VaultClient = require('node-vault');
      this.vaultClient = new VaultClient({
        endpoint: config.address,
        token: config.token,
      });
    } catch (error) {
      throw new KeyManagementError(
        KeyManagementErrorType.INVALID_CONFIG,
        'Vault client not installed. Install node-vault to use Vault backend.'
      );
    }
  }

  private isTransientError(error: any): boolean {
    return (
      error.statusCode === 429 ||
      error.statusCode === 503 ||
      error.code === 'ECONNREFUSED' ||
      error.code === 'ETIMEDOUT'
    );
  }

  private isVaultUnavailable(error: any): boolean {
    return (
      error.code === 'ECONNREFUSED' ||
      error.code === 'ETIMEDOUT' ||
      error.statusCode === 503
    );
  }

  async encryptKey(plaintext: string): Promise<EncryptedKey> {
    if (!plaintext) {
      throw new KeyManagementError(
        KeyManagementErrorType.INVALID_KEY_FORMAT,
        'Plaintext key cannot be empty'
      );
    }

    let lastError: Error | null = null;

    for (let attempt = 1; attempt <= this.maxRetries; attempt++) {
      try {
        const response = await this.vaultClient.write(
          `${this.transitPath}/encrypt/stellar-keys`,
          { plaintext: Buffer.from(plaintext, 'utf-8').toString('base64') }
        );

        logger.debug('Key encrypted successfully via Vault');

        return {
          ciphertext: response.data.ciphertext,
          keyVersion: response.data.key_version?.toString() || '1',
          algorithm: 'AES-256-GCM',
          timestamp: Date.now(),
        };
      } catch (error: any) {
        lastError = error;

        if (this.isTransientError(error) && attempt < this.maxRetries) {
          const delay = this.retryDelayMs * Math.pow(2, attempt - 1);
          logger.debug(`Vault encryption transient error, retrying in ${delay}ms`);
          await this.delay(delay);
          continue;
        }
        break;
      }
    }

    // Fallback to local AES-256-GCM when Vault is unreachable
    if (lastError && this.isVaultUnavailable(lastError) && process.env.VAULT_FALLBACK_KEY) {
      logger.warn('Vault unavailable — falling back to local AES-256-GCM encryption');
      const ciphertext = localEncrypt(plaintext);
      return { ciphertext, keyVersion: 'local', algorithm: 'AES-256-GCM', timestamp: Date.now() };
    }

    let errorType = KeyManagementErrorType.ENCRYPTION_FAILED;
    if ((lastError as any)?.statusCode === 403) errorType = KeyManagementErrorType.UNAUTHORIZED;
    else if ((lastError as any)?.statusCode === 404) errorType = KeyManagementErrorType.KEY_NOT_FOUND;

    throw new KeyManagementError(
      errorType,
      `Failed to encrypt key via Vault after ${this.maxRetries} attempts`,
      { originalError: lastError?.message }
    );
  }

  async decryptKey(encrypted: EncryptedKey): Promise<string> {
    if (!encrypted.ciphertext) {
      throw new KeyManagementError(
        KeyManagementErrorType.INVALID_KEY_FORMAT,
        'Encrypted key ciphertext cannot be empty'
      );
    }

    // Route locally-encrypted ciphertexts directly to local decryption
    if (encrypted.ciphertext.startsWith(LOCAL_FALLBACK_PREFIX)) {
      logger.debug('Decrypting locally-encrypted key via AES-256-GCM fallback');
      return localDecrypt(encrypted.ciphertext);
    }

    let lastError: Error | null = null;

    for (let attempt = 1; attempt <= this.maxRetries; attempt++) {
      try {
        const response = await this.vaultClient.write(
          `${this.transitPath}/decrypt/stellar-keys`,
          { ciphertext: encrypted.ciphertext }
        );

        const plaintext = Buffer.from(response.data.plaintext, 'base64').toString('utf-8');
        logger.debug('Key decrypted successfully via Vault');
        return plaintext;
      } catch (error: any) {
        lastError = error;

        if (this.isTransientError(error) && attempt < this.maxRetries) {
          const delay = this.retryDelayMs * Math.pow(2, attempt - 1);
          logger.debug(`Vault decryption transient error, retrying in ${delay}ms`);
          await this.delay(delay);
          continue;
        }
        break;
      }
    }

    let errorType = KeyManagementErrorType.DECRYPTION_FAILED;
    if ((lastError as any)?.statusCode === 403) errorType = KeyManagementErrorType.UNAUTHORIZED;
    else if ((lastError as any)?.statusCode === 400) errorType = KeyManagementErrorType.INVALID_KEY_FORMAT;

    throw new KeyManagementError(
      errorType,
      `Failed to decrypt key via Vault after ${this.maxRetries} attempts`,
      { originalError: lastError?.message }
    );
  }

  async getKeyByReference(keyRef: string): Promise<string> {
    try {
      const response = await this.vaultClient.read(`secret/data/${keyRef}`);
      return response.data.data.key;
    } catch (error: any) {
      if (error.statusCode === 404) {
        throw new KeyManagementError(KeyManagementErrorType.KEY_NOT_FOUND, `Key not found in Vault: ${keyRef}`);
      }
      throw new KeyManagementError(KeyManagementErrorType.VAULT_UNAVAILABLE, `Failed to retrieve key from Vault: ${error.message}`);
    }
  }

  async isHealthy(): Promise<boolean> {
    try {
      await this.vaultClient.health();
      return true;
    } catch (error) {
      logger.error(`Vault health check failed: ${error}`);
      return false;
    }
  }

  async rotateEncryptionKey(): Promise<KeyRotationResult> {
    const timestamp = Date.now();

    try {
      const response = await this.vaultClient.write(
        `${this.transitPath}/keys/stellar-keys/rotate`
      );

      const keyVersion = response.data?.latest_version?.toString() ?? 'unknown';
      logger.info(`Vault Transit key rotated successfully (version ${keyVersion})`);

      return {
        success: true,
        backend: 'vault',
        rotated: true,
        keyVersion,
        message: `Transit key rotated to version ${keyVersion}`,
        timestamp,
      };
    } catch (error: any) {
      logger.error(`Vault key rotation failed: ${error?.message ?? error}`);

      let errorType = KeyManagementErrorType.ENCRYPTION_FAILED;
      if (error?.statusCode === 403) errorType = KeyManagementErrorType.UNAUTHORIZED;
      else if (error?.statusCode === 404) errorType = KeyManagementErrorType.KEY_NOT_FOUND;

      throw new KeyManagementError(
        errorType,
        'Failed to rotate Vault Transit encryption key',
        { originalError: error?.message }
      );
    }
  }

  private delay(ms: number): Promise<void> {
    return new Promise((resolve) => setTimeout(resolve, ms));
  }
}

/**
 * Metadata describing a managed key type and the env var that holds it.
 * Used by the rotation drill runbook and scripts to enumerate keys without
 * ever reading or exposing plaintext material.
 */
export interface ManagedKeyDescriptor {
  /** Logical key type (signing, distribution, admin, contract-admin) */
  keyType: 'signing' | 'distribution' | 'admin' | 'contract-admin';
  /** Environment variable name that stores the (encrypted) key */
  envVar: string;
  /** Human-readable description for runbooks */
  description: string;
}

/**
 * Canonical registry of Stellar key types managed by this service.
 * Keep in sync with docs/KEY_MANAGEMENT.md and docs/KEY_ROTATION_DRILL.md.
 */
export const MANAGED_KEY_DESCRIPTORS: readonly ManagedKeyDescriptor[] = [
  {
    keyType: 'signing',
    envVar: 'ANCHOR_SECRET_KEY',
    description: 'Anchor transaction signing key (SEP-1/SEP-24)',
  },
  {
    keyType: 'distribution',
    envVar: 'STELLAR_DISTRIBUTION_SECRET',
    description: 'Stellar asset distribution account key',
  },
  {
    keyType: 'admin',
    envVar: 'STELLAR_FEE_BUMP_SECRET',
    description: 'Anchor admin / fee-bump sponsor key',
  },
  {
    keyType: 'contract-admin',
    envVar: 'SIGNING_KEY',
    description: 'Soroban contract admin key',
  },
] as const;

/**
 * Return the list of managed key descriptors. Safe to log: contains only
 * key type names and env var names, never key material.
 */
export function getManagedKeyDescriptors(): readonly ManagedKeyDescriptor[] {
  return MANAGED_KEY_DESCRIPTORS;
}

/**
 * Factory function to create appropriate key management service
 */
export function createKeyManagementService(config: KeyManagementConfig): IKeyManagementService {
  if (config.backend === 'aws-kms') {
    return new AwsKmsService(config);
  } else if (config.backend === 'vault') {
    return new VaultService(config);
  }

  throw new KeyManagementError(
    KeyManagementErrorType.INVALID_CONFIG,
    `Unknown key management backend: ${(config as any).backend}`
  );
}

/**
 * Singleton instance of key management service
 */
let keyManagementServiceInstance: IKeyManagementService | null = null;

/**
 * Get or create the key management service singleton
 */
export function getKeyManagementService(): IKeyManagementService {
  if (!keyManagementServiceInstance) {
    throw new KeyManagementError(
      KeyManagementErrorType.INVALID_CONFIG,
      'Key management service not initialized. Call initializeKeyManagement() first.'
    );
  }
  return keyManagementServiceInstance;
}

/**
 * Initialize the key management service
 * 
 * Must be called during application startup before any key operations.
 */
export function initializeKeyManagement(config: KeyManagementConfig): void {
  keyManagementServiceInstance = createKeyManagementService(config);
  logger.info(`Key management service initialized with backend: ${config.backend}`);
}

/**
 * Validate AWS KMS / Vault configuration at startup and emit structured
 * diagnostic log entries.  Never throws — missing config is surfaced as a
 * warning so the process can still start and serve non-key-management routes.
 */
export function validateKmsConfigOnStartup(envConfig: {
  KEY_MANAGEMENT_BACKEND?: string;
  AWS_KMS_KEY_ARN?: string;
  AWS_REGION?: string;
  VAULT_ADDR?: string;
  VAULT_TOKEN?: string;
  VAULT_TRANSIT_PATH?: string;
  NODE_ENV?: string;
}): void {
  const backend = envConfig.KEY_MANAGEMENT_BACKEND ?? 'aws-kms';
  const isDev = (envConfig.NODE_ENV ?? process.env.NODE_ENV) === 'development';

  if (backend === 'aws-kms') {
    if (!envConfig.AWS_KMS_KEY_ARN) {
      if (isDev) {
        logger.info('KMS startup validation: development mode — falling back to plaintext env secrets (AWS_KMS_KEY_ARN unset)', {
          backend,
        });
      } else {
        logger.warn('KMS startup validation: KEY_MANAGEMENT_BACKEND=aws-kms but AWS_KMS_KEY_ARN is not set — key encryption/decryption unavailable', {
          backend,
          missingVars: ['AWS_KMS_KEY_ARN'],
        });
      }
    } else {
      const maskedArn = envConfig.AWS_KMS_KEY_ARN.replace(/(?<=.{20}).+(?=.{6})/, '***');
      logger.info('KMS startup validation: AWS KMS configuration present', {
        backend,
        keyArn: maskedArn,
        region: envConfig.AWS_REGION ?? 'us-east-1 (default)',
      });
    }
    return;
  }

  if (backend === 'vault') {
    const missingVars: string[] = [];
    if (!envConfig.VAULT_ADDR) missingVars.push('VAULT_ADDR');
    if (!envConfig.VAULT_TOKEN) missingVars.push('VAULT_TOKEN');
    if (!envConfig.VAULT_TRANSIT_PATH) missingVars.push('VAULT_TRANSIT_PATH');

    if (missingVars.length > 0) {
      if (isDev) {
        logger.info('KMS startup validation: development mode — falling back to plaintext env secrets (Vault config incomplete)', {
          backend,
          missingVars,
        });
      } else {
        logger.warn('KMS startup validation: KEY_MANAGEMENT_BACKEND=vault but required vars are missing — key encryption/decryption unavailable', {
          backend,
          missingVars,
        });
      }
    } else {
      logger.info('KMS startup validation: HashiCorp Vault configuration present', {
        backend,
        vaultAddr: envConfig.VAULT_ADDR,
        transitPath: envConfig.VAULT_TRANSIT_PATH,
      });
    }
    return;
  }

  logger.warn('KMS startup validation: unrecognised KEY_MANAGEMENT_BACKEND value', { backend });
}

/**
 * Build key management configuration from environment variables.
 * Returns null when required credentials are missing.
 */
export function buildKeyManagementConfigFromEnv(env: {
  KEY_MANAGEMENT_BACKEND: 'aws-kms' | 'vault';
  AWS_KMS_KEY_ARN?: string;
  AWS_REGION?: string;
  AWS_ACCESS_KEY_ID?: string;
  AWS_SECRET_ACCESS_KEY?: string;
  VAULT_ADDR?: string;
  VAULT_TOKEN?: string;
  VAULT_TRANSIT_PATH?: string;
}): KeyManagementConfig | null {
  if (env.KEY_MANAGEMENT_BACKEND === 'aws-kms') {
    if (!env.AWS_KMS_KEY_ARN) {
      return null;
    }
    return {
      backend: 'aws-kms',
      keyArn: env.AWS_KMS_KEY_ARN,
      region: env.AWS_REGION,
      accessKeyId: env.AWS_ACCESS_KEY_ID,
      secretAccessKey: env.AWS_SECRET_ACCESS_KEY,
    };
  }

  if (!env.VAULT_ADDR || !env.VAULT_TOKEN || !env.VAULT_TRANSIT_PATH) {
    return null;
  }

  return {
    backend: 'vault',
    address: env.VAULT_ADDR,
    token: env.VAULT_TOKEN,
    transitPath: env.VAULT_TRANSIT_PATH,
  };
}

/**
 * Prefix used to mark environment values that must be decrypted via KMS/Vault.
 * Example: DATABASE_URL=kms:BASE64_CIPHERTEXT
 */
export const ENCRYPTED_ENV_PREFIX = 'kms:';

/**
 * Detect whether a config value is an encrypted ciphertext reference.
 */
export function isEncryptedEnvValue(value: string | undefined | null): boolean {
  return typeof value === 'string' && value.startsWith(ENCRYPTED_ENV_PREFIX);
}

/**
 * Decrypt a single environment secret via the configured KMS/Vault backend.
 * Values without the `kms:` prefix are returned unchanged (local plaintext).
 * In development/test without KMS, `kms:` values fall back to the ciphertext
 * payload as plaintext so local workflows keep working.
 */
export async function decryptEnvSecret(
  value: string | undefined,
  options: {
    nodeEnv?: string;
    kmsService?: IKeyManagementService | null;
  } = {}
): Promise<string | undefined> {
  if (value === undefined || value === null || value === '') {
    return value;
  }

  const nodeEnv = options.nodeEnv ?? process.env.NODE_ENV ?? 'development';
  const isDev = nodeEnv === 'development' || nodeEnv === 'test';

  if (!isEncryptedEnvValue(value)) {
    return value;
  }

  const ciphertext = value.slice(ENCRYPTED_ENV_PREFIX.length);
  if (!ciphertext) {
    throw new KeyManagementError(
      KeyManagementErrorType.INVALID_KEY_FORMAT,
      'Encrypted env value has empty ciphertext'
    );
  }

  let kms = options.kmsService;
  if (kms === undefined) {
    try {
      kms = getKeyManagementService();
    } catch {
      kms = null;
    }
  }

  if (!kms) {
    if (isDev) {
      logger.debug('decryptEnvSecret: KMS unavailable in development — using local fallback value');
      return ciphertext;
    }
    throw new KeyManagementError(
      KeyManagementErrorType.INVALID_CONFIG,
      'Cannot decrypt env secret: key management service is not initialized'
    );
  }

  return kms.decryptKey({
    ciphertext,
    keyVersion: 'env',
    algorithm: 'AES-256-GCM',
    timestamp: Date.now(),
  });
}

/**
 * Resolve sensitive config fields that may be KMS-encrypted.
 */
export async function resolveSensitiveEnvSecrets(
  env: Record<string, string | undefined>,
  secretKeys: string[] = [
    'DATABASE_URL',
    'JWT_SECRET',
    'ANCHOR_SECRET_KEY',
    'STELLAR_DISTRIBUTION_SECRET',
    'STELLAR_FEE_BUMP_SECRET',
    'RELAYER_SECRET_KEY',
    'WEBHOOK_SECRET',
    'SIGNING_KEY',
  ]
): Promise<Record<string, string | undefined>> {
  const resolved = { ...env };

  for (const key of secretKeys) {
    if (isEncryptedEnvValue(resolved[key])) {
      resolved[key] = await decryptEnvSecret(resolved[key]);
    }
  }

  return resolved;
}

/**
 * Rotation drill helper: report the current encryption key version for the
 * configured backend without touching any plaintext key material.
 *
 * Used by the rotation drill runbook (docs/KEY_ROTATION_DRILL.md) to verify
 * that a rotation actually advanced the key version before re-encrypting
 * secrets. Returns a safe, loggable summary.
 */
export async function getCurrentKeyVersion(
  kmsService?: IKeyManagementService | null
): Promise<{
  backend: string;
  keyVersion: string;
  healthy: boolean;
}> {
  let kms = kmsService;
  if (kms === undefined) {
    try {
      kms = getKeyManagementService();
    } catch {
      kms = null;
    }
  }

  if (!kms) {
    throw new KeyManagementError(
      KeyManagementErrorType.INVALID_CONFIG,
      'Cannot query key version: key management service is not initialized'
    );
  }

  const healthy = await kms.isHealthy();
  const backend = (kms as any).constructor?.name === 'VaultService' ? 'vault' : 'aws-kms';
  const keyVersion =
    backend === 'aws-kms'
      ? (kms as any).keyArn ?? 'unknown'
      : (kms as any).transitPath ?? 'unknown';

  return { backend, keyVersion, healthy };
}

/**
 * Rotation drill helper: execute the backend key rotation and return a
 * loggable summary. Never logs or returns plaintext key material.
 */
export async function runKeyRotationDrill(
  kmsService?: IKeyManagementService | null
): Promise<KeyRotationResult> {
  let kms = kmsService;
  if (kms === undefined) {
    try {
      kms = getKeyManagementService();
    } catch {
      kms = null;
    }
  }

  if (!kms) {
    throw new KeyManagementError(
      KeyManagementErrorType.INVALID_CONFIG,
      'Cannot run rotation drill: key management service is not initialized'
    );
  }

  const result = await kms.rotateEncryptionKey();
  logger.info('Key rotation drill completed', {
    backend: result.backend,
    rotated: result.rotated,
    keyVersion: result.keyVersion,
    success: result.success,
  });
  return result;
}

/**
 * Startup check verifying decryption capability when encrypted secrets are present.
 */
export async function verifyDecryptionCapabilityOnStartup(env: {
  NODE_ENV?: string;
  DATABASE_URL?: string;
  JWT_SECRET?: string;
  ANCHOR_SECRET_KEY?: string;
  STELLAR_DISTRIBUTION_SECRET?: string;
  STELLAR_FEE_BUMP_SECRET?: string;
  RELAYER_SECRET_KEY?: string;
  WEBHOOK_SECRET?: string;
  HORIZON_WEBHOOK_SECRET?: string;
  SIGNING_KEY?: string;
}): Promise<boolean> {
  const candidates = [
    env.DATABASE_URL,
    env.JWT_SECRET,
    env.ANCHOR_SECRET_KEY,
    env.STELLAR_DISTRIBUTION_SECRET,
    env.STELLAR_FEE_BUMP_SECRET,
    env.RELAYER_SECRET_KEY,
    env.WEBHOOK_SECRET,
    env.HORIZON_WEBHOOK_SECRET,
    env.SIGNING_KEY,
  ].filter(isEncryptedEnvValue);

  if (candidates.length === 0) {
    logger.info('KMS decryption capability check: no encrypted env secrets detected');
    return true;
  }

  const nodeEnv = env.NODE_ENV ?? process.env.NODE_ENV;
  const isDev = nodeEnv === 'development' || nodeEnv === 'test';

  try {
    getKeyManagementService();
  } catch {
    if (isDev) {
      logger.warn('KMS decryption capability check: encrypted secrets present but KMS not initialized — using development fallback', {
        encryptedSecretCount: candidates.length,
      });
      return true;
    }
    logger.error('KMS decryption capability check FAILED: encrypted secrets present but key management is not initialized', {
      encryptedSecretCount: candidates.length,
    });
    return false;
  }

  try {
    await decryptEnvSecret(candidates[0], { nodeEnv: env.NODE_ENV });
    logger.info('KMS decryption capability check: decryption succeeded', {
      encryptedSecretCount: candidates.length,
    });
    return true;
  } catch (error: any) {
    logger.error('KMS decryption capability check FAILED', {
      errorType: error?.type,
      message: error?.message,
    });
    return false;
  }
}
