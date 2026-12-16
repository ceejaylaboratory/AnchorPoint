import crypto from 'crypto';

/**
 * AES-256-GCM Encryption Service
 * Secures PII data at rest.
 *
 * Encrypted payload format (stored as a single string):
 *   <hexIV>:<hexCiphertext>:<hexAuthTag>
 *
 * Key-rotated payload format (versioned, includes key id):
 *   v2:<keyId>:<hexIV>:<hexCiphertext>:<hexAuthTag>
 *
 * This self-contained format lets the middleware store everything in one
 * database column without needing separate IV/tag columns.
 *
 * Key configuration (environment):
 *   ENCRYPTION_KEY            – active 32-byte key (required in production)
 *   ENCRYPTION_KEY_ID         – identifier for the active key (default: "v1")
 *   ENCRYPTION_KEYS           – optional JSON map of keyId -> 32-byte key, used
 *                               to decrypt data written with previous keys
 *                               during rotation, e.g. {"v1":"...","v2":"..."}
 *   ENCRYPTION_ALLOW_DEV_KEY  – set to "true" to permit the insecure local-dev
 *                               fallback key (never allowed in production)
 *
 * Rotation runbook:
 *   1. Generate a new 32-byte key and add it to ENCRYPTION_KEYS under a new id.
 *   2. Set ENCRYPTION_KEY to the new key and ENCRYPTION_KEY_ID to the new id.
 *   3. Deploy. New writes use the new key; old rows still decrypt via
 *      ENCRYPTION_KEYS.
 *   4. Run the re-encryption migration (see `rotatePiiPayload`) to rewrite old
 *      rows with the active key.
 *   5. Remove the retired key from ENCRYPTION_KEYS once no rows reference it.
 */
export class CryptoService {
  private readonly algorithm = 'aes-256-gcm';
  private readonly key: Buffer;
  private readonly keyId: string;
  private readonly keys: Map<string, Buffer>;

  constructor() {
    const isProduction = process.env.NODE_ENV === 'production';
    const allowDevKey = process.env.ENCRYPTION_ALLOW_DEV_KEY === 'true';
    const DEV_FALLBACK_KEY = '12345678901234567890123456789012';

    let keyString = process.env.ENCRYPTION_KEY;

    if (!keyString) {
      if (isProduction || !allowDevKey) {
        throw new Error(
          'ENCRYPTION_KEY is not configured. A 32-byte key must be provided via ' +
            'KMS/vault in production. Set ENCRYPTION_ALLOW_DEV_KEY=true only for local dev/testing.'
        );
      }
      keyString = DEV_FALLBACK_KEY;
    }

    if (Buffer.byteLength(keyString, 'utf8') !== 32) {
      throw new Error('ENCRYPTION_KEY must be exactly 32 bytes long');
    }

    this.key = Buffer.from(keyString, 'utf8');
    this.keyId = process.env.ENCRYPTION_KEY_ID?.trim() || 'v1';
    if (!/^[A-Za-z0-9._-]{1,64}$/.test(this.keyId)) {
      throw new Error(
        'ENCRYPTION_KEY_ID must be 1-64 chars of [A-Za-z0-9._-]'
      );
    }

    this.keys = new Map<string, Buffer>([[this.keyId, this.key]]);

    const rawKeys = process.env.ENCRYPTION_KEYS;
    if (rawKeys) {
      let parsed: unknown;
      try {
        parsed = JSON.parse(rawKeys);
      } catch {
        throw new Error('ENCRYPTION_KEYS must be valid JSON mapping keyId -> key');
      }
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
        throw new Error('ENCRYPTION_KEYS must be a JSON object mapping keyId -> key');
      }
      for (const [id, value] of Object.entries(parsed as Record<string, unknown>)) {
        if (!/^[A-Za-z0-9._-]{1,64}$/.test(id)) {
          throw new Error(`Invalid key id in ENCRYPTION_KEYS: "${id}"`);
        }
        if (typeof value !== 'string' || Buffer.byteLength(value, 'utf8') !== 32) {
          throw new Error(
            `Key "${id}" in ENCRYPTION_KEYS must be a 32-byte string`
          );
        }
        this.keys.set(id, Buffer.from(value, 'utf8'));
      }
    }
  }

  /** Returns the id of the key currently used for encryption. */
  getActiveKeyId(): string {
    return this.keyId;
  }
======

<<<<<<< SEARCH
  /**
   * Encrypts a string and returns the encrypted string along with the Initialization Vector (IV).
   * The auth tag is appended to the encrypted string.
   *
   * @returns `{ encryptedData: "<hex_ciphertext>:<hex_authTag>", iv: "<hex_iv>" }`
   */
  encrypt(text: string): { encryptedData: string; iv: string } {
    const iv = crypto.randomBytes(16);
    const cipher = crypto.createCipheriv(this.algorithm, this.key, iv);

    let encrypted = cipher.update(text, 'utf8', 'hex');
    encrypted += cipher.final('hex');

    const authTag = cipher.getAuthTag().toString('hex');

    return {
      encryptedData: encrypted + ':' + authTag,
      iv: iv.toString('hex')
    };
  }

  /**
   * Decrypts a string using the provided Initialization Vector (IV).
   */
  decrypt(encryptedDataWithTag: string, ivHex: string): string {
    const [encryptedText, authTagHex] = encryptedDataWithTag.split(':');
    if (!encryptedText || !authTagHex) {
      throw new Error('Invalid encrypted data format. Expected encryptedText:authTag');
    }

    const iv = Buffer.from(ivHex, 'hex');
    const authTag = Buffer.from(authTagHex, 'hex');
    const decipher = crypto.createDecipheriv(this.algorithm, this.key, iv);

    decipher.setAuthTag(authTag);

    let decrypted = decipher.update(encryptedText, 'hex', 'utf8');
    decrypted += decipher.final('utf8');

    return decrypted;
  }

  /**
   * Encrypts a plain-text value into a self-contained string:
   *   `<hexIV>:<hexCiphertext>:<hexAuthTag>`
   *
   * Use this variant for storing PII in a single database column.
   */
  encryptPii(plaintext: string): string {
    const { encryptedData, iv } = this.encrypt(plaintext);
    return `${iv}:${encryptedData}`;
  }

  /**
   * Decrypts a self-contained PII payload produced by `encryptPii`.
   * Expected format: `<hexIV>:<hexCiphertext>:<hexAuthTag>`
   */
  decryptPii(payload: string): string {
    // format: <iv>:<ciphertext>:<authtag>  (3 segments)
    const firstColon = payload.indexOf(':');
    if (firstColon === -1) {
      throw new Error('Invalid PII payload format');
    }
    const ivHex = payload.slice(0, firstColon);
    const rest = payload.slice(firstColon + 1); // <ciphertext>:<authtag>
    return this.decrypt(rest, ivHex);
  }

  /**
   * Returns true when the given string looks like an encrypted PII payload
   * (i.e. has the <hexIV>:<hexCiphertext>:<hexAuthTag> structure).
   */
  isEncrypted(value: string): boolean {
    const parts = value.split(':');
    // IV (32 hex chars) + ciphertext (non-empty hex) + authTag (32 hex chars)
    return (
      parts.length === 3 &&
      /^[0-9a-f]{32}$/i.test(parts[0]) &&
      parts[1].length > 0 &&
      /^[0-9a-f]{32}$/i.test(parts[2])
    );
  }
}
=======
  /**
   * Encrypts a string and returns the encrypted string along with the Initialization Vector (IV).
   * The auth tag is appended to the encrypted string.
   *
   * @returns `{ encryptedData: "<hex_ciphertext>:<hex_authTag>", iv: "<hex_iv>" }`
   */
  encrypt(text: string): { encryptedData: string; iv: string } {
    const iv = crypto.randomBytes(16);
    const cipher = crypto.createCipheriv(this.algorithm, this.key, iv);

    let encrypted = cipher.update(text, 'utf8', 'hex');
    encrypted += cipher.final('hex');

    const authTag = cipher.getAuthTag().toString('hex');

    return {
      encryptedData: encrypted + ':' + authTag,
      iv: iv.toString('hex')
    };
  }

  /**
   * Decrypts a string using the provided Initialization Vector (IV).
   * When `keyId` is provided the corresponding key from the keyring is used;
   * otherwise the active key is used.
   */
  decrypt(encryptedDataWithTag: string, ivHex: string, keyId?: string): string {
    const [encryptedText, authTagHex] = encryptedDataWithTag.split(':');
    if (!encryptedText || !authTagHex) {
      throw new Error('Invalid encrypted data format. Expected encryptedText:authTag');
    }

    const key = keyId ? this.keys.get(keyId) : this.key;
    if (!key) {
      throw new Error(`Unknown encryption key id: "${keyId}"`);
    }

    const iv = Buffer.from(ivHex, 'hex');
    const authTag = Buffer.from(authTagHex, 'hex');
    const decipher = crypto.createDecipheriv(this.algorithm, key, iv);

    decipher.setAuthTag(authTag);

    let decrypted = decipher.update(encryptedText, 'hex', 'utf8');
    decrypted += decipher.final('utf8');

    return decrypted;
  }

  /**
   * Encrypts a plain-text value into a self-contained, versioned string:
   *   `v2:<keyId>:<hexIV>:<hexCiphertext>:<hexAuthTag>`
   *
   * Use this variant for storing PII in a single database column.
   */
  encryptPii(plaintext: string): string {
    const { encryptedData, iv } = this.encrypt(plaintext);
    return `v2:${this.keyId}:${iv}:${encryptedData}`;
  }

  /**
   * Decrypts a self-contained PII payload produced by `encryptPii`.
   * Supports both the versioned format (`v2:<keyId>:<iv>:<ciphertext>:<tag>`)
   * and the legacy unversioned format (`<iv>:<ciphertext>:<tag>`).
   */
  decryptPii(payload: string): string {
    const parts = payload.split(':');

    if (parts[0] === 'v2') {
      if (parts.length !== 5) {
        throw new Error('Invalid versioned PII payload format');
      }
      const [, keyId, ivHex, ciphertext, authTag] = parts;
      return this.decrypt(`${ciphertext}:${authTag}`, ivHex, keyId);
    }

    // Legacy format: <iv>:<ciphertext>:<authtag>  (3 segments)
    if (parts.length !== 3) {
      throw new Error('Invalid PII payload format');
    }
    const [ivHex, ciphertext, authTag] = parts;
    return this.decrypt(`${ciphertext}:${authTag}`, ivHex);
  }

  /**
   * Re-encrypts an existing payload with the active key. Returns the payload
   * unchanged if it is already encrypted with the active key. Used by the
   * rotation migration to rewrite rows after a key change.
   */
  rotatePiiPayload(payload: string): string {
    const parts = payload.split(':');
    if (parts[0] === 'v2' && parts[1] === this.keyId) {
      return payload;
    }
    const plaintext = this.decryptPii(payload);
    return this.encryptPii(plaintext);
  }

  /**
   * Returns true when the given string looks like an encrypted PII payload
   * (versioned `v2:<keyId>:<iv>:<ciphertext>:<tag>` or legacy
   * `<iv>:<ciphertext>:<tag>`).
   */
  isEncrypted(value: string): boolean {
    const parts = value.split(':');

    if (parts[0] === 'v2') {
      return (
        parts.length === 5 &&
        /^[A-Za-z0-9._-]{1,64}$/.test(parts[1]) &&
        /^[0-9a-f]{32}$/i.test(parts[2]) &&
        parts[3].length > 0 &&
        /^[0-9a-f]{32}$/i.test(parts[4])
      );
    }

    // IV (32 hex chars) + ciphertext (non-empty hex) + authTag (32 hex chars)
    return (
      parts.length === 3 &&
      /^[0-9a-f]{32}$/i.test(parts[0]) &&
      parts[1].length > 0 &&
      /^[0-9a-f]{32}$/i.test(parts[2])
    );
  }
}

  /**
   * Encrypts a string and returns the encrypted string along with the Initialization Vector (IV).
   * The auth tag is appended to the encrypted string.
   *
   * @returns `{ encryptedData: "<hex_ciphertext>:<hex_authTag>", iv: "<hex_iv>" }`
   */
  encrypt(text: string): { encryptedData: string; iv: string } {
    const iv = crypto.randomBytes(16);
    const cipher = crypto.createCipheriv(this.algorithm, this.key, iv);

    let encrypted = cipher.update(text, 'utf8', 'hex');
    encrypted += cipher.final('hex');

    const authTag = cipher.getAuthTag().toString('hex');

    return {
      encryptedData: encrypted + ':' + authTag,
      iv: iv.toString('hex')
    };
  }

  /**
   * Decrypts a string using the provided Initialization Vector (IV).
   */
  decrypt(encryptedDataWithTag: string, ivHex: string): string {
    const [encryptedText, authTagHex] = encryptedDataWithTag.split(':');
    if (!encryptedText || !authTagHex) {
      throw new Error('Invalid encrypted data format. Expected encryptedText:authTag');
    }

    const iv = Buffer.from(ivHex, 'hex');
    const authTag = Buffer.from(authTagHex, 'hex');
    const decipher = crypto.createDecipheriv(this.algorithm, this.key, iv);

    decipher.setAuthTag(authTag);

    let decrypted = decipher.update(encryptedText, 'hex', 'utf8');
    decrypted += decipher.final('utf8');

    return decrypted;
  }

  /**
   * Encrypts a plain-text value into a self-contained string:
   *   `<hexIV>:<hexCiphertext>:<hexAuthTag>`
   *
   * Use this variant for storing PII in a single database column.
   */
  encryptPii(plaintext: string): string {
    const { encryptedData, iv } = this.encrypt(plaintext);
    return `${iv}:${encryptedData}`;
  }

  /**
   * Decrypts a self-contained PII payload produced by `encryptPii`.
   * Expected format: `<hexIV>:<hexCiphertext>:<hexAuthTag>`
   */
  decryptPii(payload: string): string {
    // format: <iv>:<ciphertext>:<authtag>  (3 segments)
    const firstColon = payload.indexOf(':');
    if (firstColon === -1) {
      throw new Error('Invalid PII payload format');
    }
    const ivHex = payload.slice(0, firstColon);
    const rest = payload.slice(firstColon + 1); // <ciphertext>:<authtag>
    return this.decrypt(rest, ivHex);
  }

  /**
   * Returns true when the given string looks like an encrypted PII payload
   * (i.e. has the <hexIV>:<hexCiphertext>:<hexAuthTag> structure).
   */
  isEncrypted(value: string): boolean {
    const parts = value.split(':');
    // IV (32 hex chars) + ciphertext (non-empty hex) + authTag (32 hex chars)
    return (
      parts.length === 3 &&
      /^[0-9a-f]{32}$/i.test(parts[0]) &&
      parts[1].length > 0 &&
      /^[0-9a-f]{32}$/i.test(parts[2])
    );
  }
}

export const cryptoService = new CryptoService();

// ── PII field definitions ─────────────────────────────────────────────────────
// Prisma model name → set of column names that hold PII and must be
// encrypted at rest.  Extend this map when new PII fields are added.

export const PII_FIELDS: Record<string, Set<string>> = {
  KycCustomer: new Set(['firstName', 'lastName', 'email']),
  User: new Set(['email', 'phone']),
};

// ── Prisma middleware helpers ─────────────────────────────────────────────────

type PlainObject = Record<string, unknown>;

/**
 * Encrypts every PII field present in `data` for the given Prisma model.
 * Unknown models or fields are left untouched.
 */
export function encryptPiiFields(model: string, data: PlainObject): PlainObject {
  const fields = PII_FIELDS[model];
  if (!fields) return data;

  const result = { ...data };
  for (const field of fields) {
    const value = result[field];
    if (typeof value === 'string' && value.length > 0) {
      // Never double-encrypt a value that is already an encrypted payload.
      if (cryptoService.isEncrypted(value)) continue;
      result[field] = cryptoService.encryptPii(value);
    }
  }
  return result;
}

/**
 * Decrypts every PII field present in `record` for the given Prisma model.
 * Fields that are null, undefined, or do not match the encrypted format are
 * returned as-is so that partially-migrated data does not break reads.
 */
export function decryptPiiFields(model: string, record: PlainObject): PlainObject {
  const fields = PII_FIELDS[model];
  if (!fields) return record;

  const result = { ...record };
  for (const field of fields) {
    const value = result[field];
    if (typeof value === 'string' && value.length > 0) {
      if (!cryptoService.isEncrypted(value)) {
        // Plain-text (pre-migration row) — leave as-is to avoid data loss.
        continue;
      }
      try {
        result[field] = cryptoService.decryptPii(value);
      } catch {
        // If decryption fails the value is likely plain-text (pre-migration row).
        // Leave it as-is to avoid data loss.
      }
    }
  }
  return result;
}

// ── Prisma $use middleware ────────────────────────────────────────────────────

type MiddlewareParams = {
  model?: string;
  action: string;
  args: PlainObject;
};

type NextFn = (params: MiddlewareParams) => Promise<unknown>;

/**
 * Prisma middleware that transparently encrypts PII on write and decrypts on
 * read for all models listed in `PII_FIELDS`.
 *
 * Usage (in lib/prisma.ts or similar):
 *   prisma.$use(piiEncryptionMiddleware);
 *
 * Write actions covered : create, update, upsert, createMany, updateMany
 * Read actions covered  : findUnique, findFirst, findMany, findUniqueOrThrow,
 *                         findFirstOrThrow
 */
export async function piiEncryptionMiddleware(
  params: MiddlewareParams,
  next: NextFn
): Promise<unknown> {
  const model = params.model ?? '';

  // ── Encrypt on write ──────────────────────────────────────────────────────
  if (['create', 'update'].includes(params.action)) {
    const args = params.args as { data?: PlainObject };
    if (args.data && typeof args.data === 'object') {
      args.data = encryptPiiFields(model, args.data as PlainObject);
    }
  }

  if (params.action === 'upsert') {
    const args = params.args as { create?: PlainObject; update?: PlainObject };
    if (args.create) args.create = encryptPiiFields(model, args.create);
    if (args.update) args.update = encryptPiiFields(model, args.update);
  }

  if (['createMany', 'updateMany'].includes(params.action)) {
    const args = params.args as { data?: PlainObject | PlainObject[] };
    if (Array.isArray(args.data)) {
      args.data = args.data.map((item) => encryptPiiFields(model, item));
    } else if (args.data && typeof args.data === 'object') {
      args.data = encryptPiiFields(model, args.data as PlainObject);
    }
  }

  // Encrypt PII used in `where` clauses so lookups by PII fields still match
  // encrypted rows (e.g. findUnique({ where: { email } })).
  if (params.args && typeof params.args === 'object') {
    const args = params.args as { where?: PlainObject };
    if (args.where && typeof args.where === 'object') {
      args.where = encryptPiiFields(model, args.where);
    }
  }

  const result = await next(params);

  // ── Decrypt on read ───────────────────────────────────────────────────────
  const readActions = new Set([
    'findUnique',
    'findFirst',
    'findMany',
    'findUniqueOrThrow',
    'findFirstOrThrow',
  ]);

  if (readActions.has(params.action)) {
    if (Array.isArray(result)) {
      return result.map((record) =>
        record && typeof record === 'object'
          ? decryptPiiFields(model, record as PlainObject)
          : record
      );
    }
    if (result && typeof result === 'object') {
      return decryptPiiFields(model, result as PlainObject);
    }
  }

  return result;
}
