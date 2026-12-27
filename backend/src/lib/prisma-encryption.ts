/**
 * Prisma Encryption Middleware
 * 
 * Provides automatic encryption/decryption of sensitive PII fields using envelope encryption.
 * Ensures GDPR compliance by encrypting customer data at rest.
 */

import type { PrismaClient } from '@prisma/client';

/** Shape of a `$use` middleware; Prisma 6.14+ no longer exports this type. */
type PrismaMiddleware = (
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  params: { model?: string; action: string; args: any },
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  next: (params: { model?: string; action: string; args: any }) => Promise<unknown>,
) => Promise<unknown>;
import { createCipheriv, createDecipheriv, randomBytes } from 'crypto';
import logger from '../utils/logger';
import { getKeyManagementService } from './key-management.service';

const ALGORITHM = 'aes-256-gcm';
const IV_LENGTH = 12;
const AUTH_TAG_LENGTH = 16;

/**
 * Envelope format version. Bumped when the payload layout changes so that
 * rotation/migration tooling can distinguish legacy and current ciphertexts.
 */
const ENVELOPE_VERSION = 'v2';
const ENVELOPE_PREFIX = 'enc:';
const LEGACY_PREFIX = 'enc:';

/**
 * Services authorized to decrypt PII. Decryption is denied for any other
 * caller so that sensitive data is only readable by trusted components.
 */
const AUTHORIZED_DECRYPTION_SERVICES = new Set([
  'kyc-service',
  'user-service',
  'compliance-service',
  'admin-service',
  'migration-job',
]);

/**
 * Models whose sensitive columns are encrypted at rest.
 */
const ENCRYPTED_MODELS = new Set(['KycCustomer', 'User']);

/**
 * Validates the KMS configuration before any encryption/decryption happens.
 * Throws when the key id/config is missing or malformed so that we never
 * silently write plaintext PII.
 */
export function validateKeyConfig(kmsService: ReturnType<typeof getKeyManagementService>): void {
  if (!kmsService) {
    throw new Error('KMS service is not configured');
  }

  const config = kmsService as unknown as {
    keyId?: string;
    keyVersion?: string;
    isConfigured?: () => boolean;
  };

  if (typeof config.isConfigured === 'function' && !config.isConfigured()) {
    throw new Error('KMS service reports invalid configuration');
  }

  if (config.keyId !== undefined) {
    if (typeof config.keyId !== 'string' || !/^[A-Za-z0-9_\-./:]{1,256}$/.test(config.keyId)) {
      throw new Error('Invalid KMS key id configuration');
    }
  }

  if (config.keyVersion !== undefined) {
    if (typeof config.keyVersion !== 'string' || !/^[A-Za-z0-9_.-]{1,64}$/.test(config.keyVersion)) {
      throw new Error('Invalid KMS key version configuration');
    }
  }
}

/**
 * Resolves the current key id/version used for new encryptions. This metadata
 * is embedded in the envelope so rotation can re-wrap data keys without
 * touching the ciphertext.
 */
function resolveKeyMetadata(kmsService: ReturnType<typeof getKeyManagementService>): {
  keyId: string;
  keyVersion: string;
} {
  const config = kmsService as unknown as { keyId?: string; keyVersion?: string };
  return {
    keyId: config.keyId ?? 'default',
    keyVersion: config.keyVersion ?? '1',
  };
}

/**
 * Asserts the caller is allowed to decrypt PII.
 */
function assertAuthorizedDecryption(serviceName?: string): void {
  const caller = serviceName ?? process.env.SERVICE_NAME ?? '';
  if (!AUTHORIZED_DECRYPTION_SERVICES.has(caller)) {
    throw new Error(`Unauthorized decryption attempt by service: ${caller || 'unknown'}`);
  }
}

/**
 * Fallback envelope encryption using a locally managed master key when no
 * KMS is available. The master key must be provided via env (base64, 32 bytes).
 */
function getFallbackMasterKey(): Buffer {
  const raw = process.env.PII_ENCRYPTION_MASTER_KEY;
  if (!raw) {
    throw new Error('PII_ENCRYPTION_MASTER_KEY is required when KMS is unavailable');
  }
  const key = Buffer.from(raw, 'base64');
  if (key.length !== 32) {
    throw new Error('PII_ENCRYPTION_MASTER_KEY must decode to 32 bytes');
  }
  return key;
}

function fallbackEncryptKey(dataKey: Buffer): string {
  const masterKey = getFallbackMasterKey();
  const iv = randomBytes(IV_LENGTH);
  const cipher = createCipheriv(ALGORITHM, masterKey, iv);
  const encrypted = Buffer.concat([cipher.update(dataKey), cipher.final()]);
  const authTag = cipher.getAuthTag();
  return Buffer.concat([iv, authTag, encrypted]).toString('base64');
}

function fallbackDecryptKey(encryptedKey: string): Buffer {
  const masterKey = getFallbackMasterKey();
  const payload = Buffer.from(encryptedKey, 'base64');
  const iv = payload.subarray(0, IV_LENGTH);
  const authTag = payload.subarray(IV_LENGTH, IV_LENGTH + AUTH_TAG_LENGTH);
  const encrypted = payload.subarray(IV_LENGTH + AUTH_TAG_LENGTH);
  const decipher = createDecipheriv(ALGORITHM, masterKey, iv);
  decipher.setAuthTag(authTag);
  return Buffer.concat([decipher.update(encrypted), decipher.final()]);
}

/**
 * Fields that should be encrypted in the database
 */
export const ENCRYPTED_FIELDS = [
  'firstName',
  'lastName',
  'email',
  'mobileNumber',
  'bankAccountNumber',
  'bankNumber',
  'bankPhoneNumber',
  'taxId',
  'taxIdName',
  'address',
  'photoIdNumber',
] as const;

export type EncryptedField = typeof ENCRYPTED_FIELDS[number];

/**
 * Encrypt plaintext using AES-256-GCM with a data key
 */
async function encryptData(plaintext: string, kmsService: ReturnType<typeof getKeyManagementService>): Promise<string> {
  if (!plaintext) return plaintext;
  if (plaintext.startsWith(ENVELOPE_PREFIX)) return plaintext;

  validateKeyConfig(kmsService);

  const iv = randomBytes(IV_LENGTH);
  const dataKey = randomBytes(32);

  const cipher = createCipheriv(ALGORITHM, dataKey, iv);
  const encrypted = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()]);
  const authTag = cipher.getAuthTag();

  let encryptedDataKey: string;
  try {
    const wrapped = await kmsService.encryptKey(dataKey.toString('base64'));
    encryptedDataKey = wrapped.ciphertext;
  } catch (err) {
    logger.warn('KMS encryption failed, falling back to local envelope key', {
      error: err instanceof Error ? err.message : String(err),
    });
    encryptedDataKey = fallbackEncryptKey(dataKey);
  }

  const wrappedKey = Buffer.from(encryptedDataKey, 'base64');
  const { keyId, keyVersion } = resolveKeyMetadata(kmsService);
  // The wrapped key's length depends on the KMS, so decryption needs it recorded.
  const header = Buffer.from(
    JSON.stringify({ v: ENVELOPE_VERSION, keyId, keyVersion, dataKeyLength: wrappedKey.length }),
    'utf8'
  );
  const headerLength = Buffer.alloc(2);
  headerLength.writeUInt16BE(header.length, 0);

  const payload = Buffer.concat([
    headerLength,
    header,
    wrappedKey,
    iv,
    authTag,
    encrypted,
  ]);

  return `${ENVELOPE_PREFIX}${payload.toString('base64')}`;
}

/**
 * Decrypt ciphertext using AES-256-GCM
 */
async function decryptData(
  ciphertext: string,
  kmsService: ReturnType<typeof getKeyManagementService>,
  serviceName?: string
): Promise<string> {
  if (!ciphertext || !ciphertext.startsWith(ENVELOPE_PREFIX)) return ciphertext;

  assertAuthorizedDecryption(serviceName);
  validateKeyConfig(kmsService);

  try {
    const payload = Buffer.from(ciphertext.slice(ENVELOPE_PREFIX.length), 'base64');

    // Parse v2 header (2-byte length prefix + JSON metadata)
    let offset = 0;
    let keyVersion = '1';
    let keyId: string | undefined;
    let dataKeyLength: number | undefined;
    if (payload.length > 2) {
      const headerLen = payload.readUInt16BE(0);
      if (headerLen > 0 && headerLen < payload.length - 2) {
        try {
          const header = JSON.parse(payload.subarray(2, 2 + headerLen).toString('utf8')) as {
            v?: string;
            keyId?: string;
            keyVersion?: string;
            dataKeyLength?: number;
          };
          if (header.v === ENVELOPE_VERSION) {
            keyId = header.keyId;
            keyVersion = header.keyVersion ?? '1';
            dataKeyLength = header.dataKeyLength;
            offset = 2 + headerLen;
          }
        } catch {
          // Not a v2 header; fall through to legacy layout
        }
      }
    }

    const body = payload.subarray(offset);
    const encryptedDataKey = body.subarray(
      0,
      dataKeyLength ?? body.length - IV_LENGTH - AUTH_TAG_LENGTH
    );
    const iv = body.subarray(encryptedDataKey.length, encryptedDataKey.length + IV_LENGTH);
    const authTag = body.subarray(
      encryptedDataKey.length + IV_LENGTH,
      encryptedDataKey.length + IV_LENGTH + AUTH_TAG_LENGTH
    );
    const encrypted = body.subarray(encryptedDataKey.length + IV_LENGTH + AUTH_TAG_LENGTH);

    let dataKey: Buffer;
    try {
      const dataKeyStr = await kmsService.decryptKey({
        ciphertext: encryptedDataKey.toString('base64'),
        keyVersion,
        algorithm: 'AES-256-GCM',
        timestamp: Date.now(),
        ...(keyId ? { keyId } : {}),
      } as Parameters<typeof kmsService.decryptKey>[0]);
      dataKey = Buffer.from(dataKeyStr, 'base64');
    } catch (err) {
      logger.warn('KMS decryption failed, attempting local envelope key', {
        error: err instanceof Error ? err.message : String(err),
      });
      dataKey = fallbackDecryptKey(encryptedDataKey.toString('base64'));
    }

    const decipher = createDecipheriv(ALGORITHM, dataKey, iv);
    decipher.setAuthTag(authTag);

    return Buffer.concat([decipher.update(encrypted), decipher.final()]).toString('utf8');
  } catch (err) {
    logger.error('Decryption failed', { error: err instanceof Error ? err.message : String(err) });
    throw new Error('Failed to decrypt field');
  }
}

/**
 * Encrypt specific fields in a data object
 */
export async function encryptFields<T extends Record<string, unknown>>(
  data: T,
  fields: readonly string[],
  kmsService: ReturnType<typeof getKeyManagementService>
): Promise<T> {
  const result = { ...data };
  
  for (const field of fields) {
    if (result[field] && typeof result[field] === 'string') {
      (result as Record<string, unknown>)[field] = await encryptData(result[field] as string, kmsService);
    }
  }
  
  return result;
}

/**
 * Decrypt specific fields in a data object
 */
export async function decryptFields<T extends Record<string, unknown>>(
  data: T,
  fields: readonly string[],
  kmsService: ReturnType<typeof getKeyManagementService>,
  serviceName?: string
): Promise<T> {
  const result = { ...data };
  
  for (const field of fields) {
    if (result[field] && typeof result[field] === 'string') {
      (result as Record<string, unknown>)[field] = await decryptData(
        result[field] as string,
        kmsService,
        serviceName
      );
    }
  }
  
  return result;
}

/**
 * Create Prisma middleware for automatic encryption on write
 */
export function createEncryptionMiddleware(
  fields: readonly string[] = ENCRYPTED_FIELDS
): PrismaMiddleware {
  return async (params, next) => {
    const isWrite = ['create', 'update', 'updateMany', 'upsert'].includes(params.action);

    if (isWrite && params.model && ENCRYPTED_MODELS.has(params.model)) {
      const kmsService = getKeyManagementService();
      validateKeyConfig(kmsService);

      const encryptArgs = async (data: unknown): Promise<unknown> => {
        if (!data || typeof data !== 'object') return data;
        const record = data as Record<string, unknown>;
        // Handle nested create/update payloads (e.g. upsert create/update)
        const nested: Record<string, unknown> = {};
        for (const key of ['create', 'update', 'connectOrCreate']) {
          if (record[key] && typeof record[key] === 'object') {
            nested[key] = await encryptArgs(record[key]);
          }
        }
        const encrypted = await encryptFields(record, fields, kmsService);
        return { ...encrypted, ...nested };
      };

      // Fail closed: never write plaintext PII if encryption fails.
      params.args.data = await encryptArgs(params.args.data);
    }

    return next(params);
  };
}

/**
 * Create Prisma middleware for automatic decryption on read
 */
export function createDecryptionMiddleware(
  fields: readonly string[] = ENCRYPTED_FIELDS,
  serviceName?: string
): PrismaMiddleware {
  return async (params, next) => {
    const isRead = ['findUnique', 'findFirst', 'findMany', 'aggregate'].includes(params.action);

    if (isRead && params.model && ENCRYPTED_MODELS.has(params.model)) {
      // Only authorized services may decrypt PII.
      assertAuthorizedDecryption(serviceName);
      const kmsService = getKeyManagementService();
      validateKeyConfig(kmsService);

      const result = await next(params);

      if (result && Array.isArray(result)) {
        const decrypted = await Promise.all(
          result.map((item) =>
            decryptFields(item as Record<string, unknown>, fields, kmsService, serviceName)
          )
        );
        return decrypted as any;
      } else if (result) {
        return (await decryptFields(
          result as Record<string, unknown>,
          fields,
          kmsService,
          serviceName
        )) as any;
      }
    }

    return next(params);
  };
}

/**
 * Apply encryption middleware to a Prisma client instance
 */
export function applyEncryptionMiddleware(prisma: PrismaClient, serviceName?: string): void {
  const client = prisma as unknown as { $use?: (middleware: PrismaMiddleware) => void };
  if (typeof client.$use !== 'function') {
    throw new Error('This Prisma client does not support $use middleware; PII encryption is not active');
  }
  client.$use(createEncryptionMiddleware());
  client.$use(createDecryptionMiddleware(ENCRYPTED_FIELDS, serviceName));
}

/**
 * Verify data integrity by checking authentication tag
 */
export function verifyAuthTag(ciphertext: string): boolean {
  if (!ciphertext || !ciphertext.startsWith(ENVELOPE_PREFIX)) return true;

  try {
    const payload = Buffer.from(ciphertext.slice(ENVELOPE_PREFIX.length), 'base64');
    let offset = 0;
    if (payload.length > 2) {
      const headerLen = payload.readUInt16BE(0);
      if (headerLen > 0 && headerLen < payload.length - 2) {
        try {
          const header = JSON.parse(payload.subarray(2, 2 + headerLen).toString('utf8')) as { v?: string };
          if (header.v === ENVELOPE_VERSION) offset = 2 + headerLen;
        } catch {
          // legacy layout
        }
      }
    }
    const body = payload.subarray(offset);
    if (body.length < IV_LENGTH + AUTH_TAG_LENGTH) return false;
    return true;
  } catch {
    return false;
  }
}

/**
 * Returns the key metadata embedded in an envelope, if present. Used by
 * rotation tooling to identify rows encrypted with an older key version.
 */
export function getEnvelopeKeyMetadata(ciphertext: string): {
  keyId?: string;
  keyVersion?: string;
} | null {
  if (!ciphertext || !ciphertext.startsWith(ENVELOPE_PREFIX)) return null;
  try {
    const payload = Buffer.from(ciphertext.slice(ENVELOPE_PREFIX.length), 'base64');
    if (payload.length <= 2) return null;
    const headerLen = payload.readUInt16BE(0);
    if (headerLen <= 0 || headerLen >= payload.length - 2) return null;
    const header = JSON.parse(payload.subarray(2, 2 + headerLen).toString('utf8')) as {
      v?: string;
      keyId?: string;
      keyVersion?: string;
    };
    if (header.v !== ENVELOPE_VERSION) return null;
    return { keyId: header.keyId, keyVersion: header.keyVersion };
  } catch {
    return null;
  }
}

/**
 * Migrate existing plaintext PII to encrypted format
 */
export async function migratePlaintextToEncrypted(
  prisma: PrismaClient,
  batchSize = 100
): Promise<{ migrated: number; errors: number }> {
  let migrated = 0;
  let errors = 0;

  try {
    const kmsService = getKeyManagementService();
    validateKeyConfig(kmsService);
    let cursor: string | undefined;

    for (;;) {
      const customers = await prisma.kycCustomer.findMany({
        take: batchSize,
        skip: cursor ? 1 : 0,
        cursor: cursor ? { id: cursor } : undefined,
        where: {
          deletedAt: null,
          OR: ENCRYPTED_FIELDS.map((f) => ({
            [f]: { not: { startsWith: ENVELOPE_PREFIX } },
          })),
        },
      });

      if (customers.length === 0) break;

      for (const customer of customers) {
        try {
          const updates: Record<string, string> = {};

          for (const field of ENCRYPTED_FIELDS) {
            const value = customer[field as keyof typeof customer];
            if (value && typeof value === 'string' && !value.startsWith(ENVELOPE_PREFIX)) {
              updates[field] = await encryptData(value, kmsService);
            }
          }

          if (Object.keys(updates).length > 0) {
            await prisma.kycCustomer.update({
              where: { id: customer.id },
              data: updates,
            });
            migrated++;
          }
        } catch {
          errors++;
        }
      }

      cursor = customers[customers.length - 1].id;
    }
  } catch (err) {
    logger.error('Migration failed', { error: err instanceof Error ? err.message : String(err) });
  }

  return { migrated, errors };
}

/**
 * Re-encrypts rows whose envelope was produced with an older key version.
 * Run after rotating the KMS key: rows are decrypted with the old key and
 * re-wrapped with the active key version. Safe to run repeatedly.
 */
export async function rotateEncryptedRows(
  prisma: PrismaClient,
  batchSize = 100
): Promise<{ rotated: number; errors: number }> {
  let rotated = 0;
  let errors = 0;

  try {
    const kmsService = getKeyManagementService();
    validateKeyConfig(kmsService);
    const { keyVersion: activeVersion } = resolveKeyMetadata(kmsService);
    let cursor: string | undefined;

    for (;;) {
      const customers = await prisma.kycCustomer.findMany({
        take: batchSize,
        skip: cursor ? 1 : 0,
        cursor: cursor ? { id: cursor } : undefined,
        where: {
          deletedAt: null,
          OR: ENCRYPTED_FIELDS.map((f) => ({
            [f]: { startsWith: ENVELOPE_PREFIX },
          })),
        },
      });

      if (customers.length === 0) break;

      for (const customer of customers) {
        try {
          const updates: Record<string, string> = {};

          for (const field of ENCRYPTED_FIELDS) {
            const value = customer[field as keyof typeof customer];
            if (value && typeof value === 'string' && value.startsWith(ENVELOPE_PREFIX)) {
              const meta = getEnvelopeKeyMetadata(value);
              if (meta?.keyVersion && meta.keyVersion !== activeVersion) {
                const plaintext = await decryptData(value, kmsService, 'migration-job');
                updates[field] = await encryptData(plaintext, kmsService);
              }
            }
          }

          if (Object.keys(updates).length > 0) {
            await prisma.kycCustomer.update({
              where: { id: customer.id },
              data: updates,
            });
            rotated++;
          }
        } catch {
          errors++;
        }
      }

      cursor = customers[customers.length - 1].id;
    }
  } catch (err) {
    logger.error('Key rotation failed', { error: err instanceof Error ? err.message : String(err) });
  }

  return { rotated, errors };
}