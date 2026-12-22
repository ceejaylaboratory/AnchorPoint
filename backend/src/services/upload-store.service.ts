import { randomUUID, randomBytes, createCipheriv, createDecipheriv, createHmac, timingSafeEqual } from 'crypto';
import fs from 'fs';
import path from 'path';
import { generateStorageKey } from '../utils/storage-key';
import { getKeyManagementService } from '../lib/key-management.service';
import { EncryptedKey } from '../lib/key-management.types';

export type UploadStatus = 'PENDING' | 'COMPLETED' | 'EXPIRED' | 'EXPIRED_DELETED' | 'CANCELLED';

export interface UploadRecord {
  uploadId: string;
  account: string;
  fieldName: string;
  storageKey: string;
  contentType: string;
  expiresAt: Date;
  status: UploadStatus;
}

/** Raised when a client supplies a raw storage path/key instead of an upload id. */
export class InvalidStorageKeyError extends Error {
  readonly code = 'invalid_storage_key' as const;

  constructor(message = 'Raw storage paths are not accepted from clients') {
    super(message);
    this.name = 'InvalidStorageKeyError';
  }
}

/** Raised when the caller is not allowed to access the requested object. */
export class UploadAccessDeniedError extends Error {
  readonly code = 'upload_access_denied' as const;

  constructor(message = 'Not authorized to access this upload') {
    super(message);
    this.name = 'UploadAccessDeniedError';
  }
}

/** Raised when a signed URL is expired, malformed, or scoped to another object. */
export class SignedUrlError extends Error {
  readonly code = 'signed_url_invalid' as const;

  constructor(message = 'Signed URL is invalid or expired') {
    super(message);
    this.name = 'SignedUrlError';
  }
}

export interface UploadAccessContext {
  account: string;
  role?: string;
}

export interface SignedDownloadUrl {
  url: string;
  expiresAt: Date;
  storageKey: string;
}

/** Roles permitted to download any account's KYC documents. */
const PRIVILEGED_ROLES = new Set(['admin', 'compliance', 'reviewer']);

/** Maximum lifetime of a signed download URL. */
export const SIGNED_URL_TTL_MS = 5 * 60 * 1000;

/** Rejects client-supplied raw storage paths/keys. Only server-generated upload ids are accepted. */
export function assertUploadId(uploadId: unknown): string {
  if (typeof uploadId !== 'string' || !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(uploadId)) {
    throw new InvalidStorageKeyError();
  }
  return uploadId;
}

/** Rejects any client-supplied value that looks like a storage path or key. */
export function assertNoRawStoragePath(value: unknown): void {
  if (value === undefined || value === null) return;
  if (typeof value !== 'string') {
    throw new InvalidStorageKeyError();
  }
  if (
    value.includes('/') ||
    value.includes('\\') ||
    value.includes('..') ||
    value.startsWith('.') ||
    path.isAbsolute(value)
  ) {
    throw new InvalidStorageKeyError();
  }
}

/** True when the caller may access the record (owner or privileged role). */
export function canAccessUpload(record: UploadRecord, ctx: UploadAccessContext): boolean {
  if (!ctx || typeof ctx.account !== 'string' || ctx.account.length === 0) return false;
  if (record.account === ctx.account) return true;
  return typeof ctx.role === 'string' && PRIVILEGED_ROLES.has(ctx.role.toLowerCase());
}

interface SignedUrlPayload {
  uploadId: string;
  storageKey: string;
  exp: number;
}

function signPayload(payload: string): string {
  const secret = process.env.UPLOAD_SIGNING_SECRET || 'dev-upload-signing-secret';
  return createHmac('sha256', secret).update(payload).digest('base64url');
}

/**
 * Raised when the object storage provider (e.g. S3) rejects or fails an
 * operation for a reason other than "object not found" — misconfigured
 * credentials, missing bucket permissions, network failures. Callers must
 * surface it instead of treating the upload as merely absent.
 */
export class UploadStorageError extends Error {
  readonly code = 'storage_provider_error' as const;
  readonly operation: string;
  readonly originalError: unknown;
  /** True when the failure is transient (network/timeout/5xx) and the client may retry. */
  readonly retryable: boolean;

  constructor(operation: string, originalError: unknown, retryable?: boolean) {
    const reason = originalError instanceof Error ? originalError.message : String(originalError);
    super(`Storage provider ${operation} failed: ${reason}`);
    this.name = 'UploadStorageError';
    this.operation = operation;
    this.originalError = originalError;
    this.retryable = retryable ?? isRetryableStorageError(originalError);
  }
}

/**
 * Raised when an upload request fails client-side validation (size, type,
 * missing fields). These failures are permanent and must not be retried.
 */
export class UploadValidationError extends Error {
  readonly code = 'upload_validation_error' as const;
  readonly retryable = false;
  readonly field?: string;

  constructor(message: string, field?: string) {
    super(message);
    this.name = 'UploadValidationError';
    this.field = field;
  }
}

/** True when a storage SDK error is likely transient and safe to retry. */
export function isRetryableStorageError(error: unknown): boolean {
  if (!error || typeof error !== 'object') return false;
  const e = error as {
    name?: string;
    Code?: string;
    code?: string;
    statusCode?: number;
    $metadata?: { httpStatusCode?: number };
  };
  const status = e.$metadata?.httpStatusCode ?? e.statusCode;
  if (typeof status === 'number') {
    return status >= 500 || status === 408 || status === 429;
  }
  const transientNames = ['TimeoutError', 'RequestTimeout', 'NetworkingError', 'ECONNRESET', 'ETIMEDOUT', 'EPIPE'];
  const name = e.name ?? e.Code ?? e.code;
  return typeof name === 'string' && transientNames.includes(name);
}

/** True when a storage SDK error means the object does not exist (S3 NotFound / NoSuchKey / 404). */
export function isStorageNotFoundError(error: unknown): boolean {
  if (!error || typeof error !== 'object') return false;
  const e = error as { name?: string; Code?: string; statusCode?: number; $metadata?: { httpStatusCode?: number } };
  return (
    e.name === 'NotFound' ||
    e.name === 'NoSuchKey' ||
    e.Code === 'NoSuchKey' ||
    e.$metadata?.httpStatusCode === 404 ||
    e.statusCode === 404
  );
}

/** Lightweight in-memory store for upload records. */
const records = new Map<string, UploadRecord>();

export const uploadStore = {
  create(account: string, fieldName: string, contentType: string, expiresAt: Date): UploadRecord {
    assertNoRawStoragePath(fieldName);
    const uploadId = randomUUID();
    const storageKey = generateStorageKey(account, fieldName, uploadId);
    const record: UploadRecord = { uploadId, account, fieldName, storageKey, contentType, expiresAt, status: 'PENDING' };
    records.set(uploadId, record);
    return record;
  },

  get(uploadId: string): UploadRecord | undefined {
    return records.get(uploadId);
  },

  setStatus(uploadId: string, status: UploadStatus): void {
    const r = records.get(uploadId);
    if (r) r.status = status;
  },

  setStorageKey(uploadId: string, storageKey: string): void {
    assertNoRawStoragePath(storageKey);
    const r = records.get(uploadId);
    if (r) r.storageKey = storageKey;
  },

  /** Discard a record, e.g. when the storage provider could not issue its upload URL. */
  remove(uploadId: string): void {
    records.delete(uploadId);
  },

  /**
   * Issues a short-lived, object-scoped signed download URL after verifying
   * ownership/role. Never accepts a raw storage path from the client.
   */
  createSignedDownloadUrl(
    uploadId: string,
    ctx: UploadAccessContext,
    ttlMs: number = SIGNED_URL_TTL_MS
  ): SignedDownloadUrl {
    const id = assertUploadId(uploadId);
    const record = records.get(id);
    if (!record) {
      throw new UploadAccessDeniedError('Upload not found or not accessible');
    }
    if (!canAccessUpload(record, ctx)) {
      throw new UploadAccessDeniedError();
    }
    if (record.status !== 'COMPLETED') {
      throw new UploadAccessDeniedError('Upload is not available for download');
    }
    const effectiveTtl = Math.max(1000, Math.min(ttlMs, SIGNED_URL_TTL_MS));
    const expiresAt = new Date(Date.now() + effectiveTtl);
    const payload: SignedUrlPayload = {
      uploadId: record.uploadId,
      storageKey: record.storageKey,
      exp: expiresAt.getTime(),
    };
    const encoded = Buffer.from(JSON.stringify(payload), 'utf8').toString('base64url');
    const signature = signPayload(encoded);
    const url = `/api/uploads/${encodeURIComponent(record.uploadId)}/download?token=${encoded}.${signature}`;
    return { url, expiresAt, storageKey: record.storageKey };
  },

  /**
   * Verifies a signed download token and returns the record it is scoped to.
   * Rejects expired tokens, tampered signatures, and tokens for other objects.
   */
  verifySignedDownloadToken(token: string, expectedUploadId?: string): UploadRecord {
    if (typeof token !== 'string' || !token.includes('.')) {
      throw new SignedUrlError();
    }
    const [encoded, signature] = token.split('.');
    if (!encoded || !signature) {
      throw new SignedUrlError();
    }
    const expectedSig = signPayload(encoded);
    const a = Buffer.from(signature);
    const b = Buffer.from(expectedSig);
    if (a.length !== b.length || !timingSafeEqual(a, b)) {
      throw new SignedUrlError();
    }
    let payload: SignedUrlPayload;
    try {
      payload = JSON.parse(Buffer.from(encoded, 'base64url').toString('utf8')) as SignedUrlPayload;
    } catch {
      throw new SignedUrlError();
    }
    if (!payload || typeof payload.exp !== 'number' || payload.exp <= Date.now()) {
      throw new SignedUrlError('Signed URL has expired');
    }
    if (expectedUploadId !== undefined && payload.uploadId !== expectedUploadId) {
      throw new SignedUrlError('Signed URL is scoped to a different object');
    }
    const record = records.get(payload.uploadId);
    if (!record || record.storageKey !== payload.storageKey) {
      throw new SignedUrlError();
    }
    return record;
  },

  /**
   * Cancel a pending upload. Completed uploads cannot be cancelled; returns
   * false when the record is missing or no longer pending.
   */
  cancel(uploadId: string): boolean {
    const r = records.get(uploadId);
    if (!r || r.status !== 'PENDING') return false;
    r.status = 'CANCELLED';
    return true;
  },

  /** Remove records that were cancelled or expired, returning the count removed. */
  purgeAborted(): number {
    let count = 0;
    for (const [id, r] of records.entries()) {
      if (r.status === 'CANCELLED' || r.status === 'EXPIRED' || r.status === 'EXPIRED_DELETED') {
        records.delete(id);
        count++;
      }
    }
    return count;
  },

  /** Test helper: clear all in-memory records. */
  _reset(): void {
    records.clear();
  },

  expireStale(): number {
    const now = new Date();
    let count = 0;
    for (const r of records.values()) {
      if (r.status === 'PENDING' && r.expiresAt < now) {
        r.status = 'EXPIRED';
        count++;
      }
    }
    return count;
  },
};

// ── KYC document encryption at rest ───────────────────────────────────
// Documents are encrypted with AES-256-GCM using a per-document data key.
// The data key is wrapped by the configured KMS/Vault backend, so only
// ciphertext and the wrapped key are ever written to storage.
//
// Encrypted file layout:
//   MAGIC | uint32 header length | JSON header { wrappedKey, iv, authTag } | ciphertext

const ENCRYPTED_DOCUMENT_MAGIC = Buffer.from('APKYC1');
const DOCUMENT_CIPHER = 'aes-256-gcm';

/** Default directory where SEP-12 multipart uploads are written. */
export const KYC_UPLOAD_DIR = path.join(process.cwd(), 'uploads/kyc');

interface EncryptedDocumentHeader {
  wrappedKey: EncryptedKey;
  iv: string;
  authTag: string;
}

/** Returns true when `data` was produced by `encryptDocument`. */
export function isEncryptedDocument(data: Buffer): boolean {
  return (
    data.length >= ENCRYPTED_DOCUMENT_MAGIC.length + 4 &&
    data.subarray(0, ENCRYPTED_DOCUMENT_MAGIC.length).equals(ENCRYPTED_DOCUMENT_MAGIC)
  );
}

/** Encrypts a document with a fresh KMS-wrapped AES-256-GCM data key. */
export async function encryptDocument(plaintext: Buffer): Promise<Buffer> {
  const dataKey = randomBytes(32);
  const iv = randomBytes(12);
  try {
    const wrappedKey = await getKeyManagementService().encryptKey(dataKey.toString('base64'));
    const cipher = createCipheriv(DOCUMENT_CIPHER, dataKey, iv);
    const ciphertext = Buffer.concat([cipher.update(plaintext), cipher.final()]);
    const header: EncryptedDocumentHeader = {
      wrappedKey,
      iv: iv.toString('base64'),
      authTag: cipher.getAuthTag().toString('base64'),
    };
    const headerBytes = Buffer.from(JSON.stringify(header), 'utf8');
    const headerLength = Buffer.alloc(4);
    headerLength.writeUInt32BE(headerBytes.length, 0);
    return Buffer.concat([ENCRYPTED_DOCUMENT_MAGIC, headerLength, headerBytes, ciphertext]);
  } finally {
    dataKey.fill(0);
  }
}

/** Decrypts a document produced by `encryptDocument`. */
export async function decryptDocument(data: Buffer): Promise<Buffer> {
  if (!isEncryptedDocument(data)) {
    throw new Error('Document is not in the encrypted document format');
  }
  const headerStart = ENCRYPTED_DOCUMENT_MAGIC.length + 4;
  const headerLength = data.readUInt32BE(ENCRYPTED_DOCUMENT_MAGIC.length);
  const header = JSON.parse(
    data.subarray(headerStart, headerStart + headerLength).toString('utf8')
  ) as EncryptedDocumentHeader;
  const ciphertext = data.subarray(headerStart + headerLength);

  const dataKey = Buffer.from(
    await getKeyManagementService().decryptKey(header.wrappedKey),
    'base64'
  );
  try {
    const decipher = createDecipheriv(DOCUMENT_CIPHER, dataKey, Buffer.from(header.iv, 'base64'));
    decipher.setAuthTag(Buffer.from(header.authTag, 'base64'));
    return Buffer.concat([decipher.update(ciphertext), decipher.final()]);
  } finally {
    dataKey.fill(0);
  }
}

/**
 * Encrypts a validated document and writes it under a random name, returning the
 * path. The plain text is never written to disk. Throws {@link UploadStorageError}
 * when encryption or the write fails.
 */
export async function storeDocument(
  plaintext: Buffer,
  fieldName: string,
  extension: string,
  dir: string = KYC_UPLOAD_DIR
): Promise<string> {
  assertNoRawStoragePath(fieldName);
  const filePath = path.join(dir, `${fieldName}-${randomUUID()}${extension}`);
  try {
    const encrypted = await encryptDocument(plaintext);
    await fs.promises.mkdir(dir, { recursive: true });
    await writeFileAtomic(filePath, encrypted);
  } catch (error) {
    throw new UploadStorageError('storeDocument', error);
  }
  return filePath;
}

/** Best-effort removal of documents whose submission did not go through. */
export async function discardStoredDocuments(filePaths: string[]): Promise<void> {
  await Promise.all(filePaths.map((filePath) => fs.promises.rm(filePath, { force: true }).catch(() => undefined)));
}

/** Encrypts a stored document in place. Already-encrypted files are left untouched. */
export async function encryptStoredDocument(filePath: string): Promise<boolean> {
  const data = await fs.promises.readFile(filePath);
  if (isEncryptedDocument(data)) {
    return false;
  }
  await writeFileAtomic(filePath, await encryptDocument(data));
  return true;
}

/** Download path: returns the plaintext of a stored document. */
export async function readStoredDocument(filePath: string): Promise<Buffer> {
  const data = await fs.promises.readFile(filePath);
  return isEncryptedDocument(data) ? decryptDocument(data) : data;
}

/**
 * Re-encrypts every stored document under the current KMS key version.
 * Plain-text documents are encrypted as part of the pass.
 */
export async function reencryptStoredDocuments(dir: string = KYC_UPLOAD_DIR): Promise<number> {
  let count = 0;
  for (const filePath of await listDocumentFiles(dir)) {
    const plaintext = await readStoredDocument(filePath);
    await writeFileAtomic(filePath, await encryptDocument(plaintext));
    count++;
  }
  return count;
}

/** One-time migration: encrypts any stored documents still in plain text. */
export async function encryptPlaintextDocuments(dir: string = KYC_UPLOAD_DIR): Promise<number> {
  let count = 0;
  for (const filePath of await listDocumentFiles(dir)) {
    if (await encryptStoredDocument(filePath)) {
      count++;
    }
  }
  return count;
}

async function listDocumentFiles(dir: string): Promise<string[]> {
  if (!fs.existsSync(dir)) {
    return [];
  }
  const entries = await fs.promises.readdir(dir, { withFileTypes: true });
  return entries.filter((e) => e.isFile()).map((e) => path.join(dir, e.name));
}

async function writeFileAtomic(filePath: string, data: Buffer): Promise<void> {
  const tmpPath = `${filePath}.${randomUUID()}.tmp`;
  try {
    await fs.promises.writeFile(tmpPath, data, { mode: 0o600 });
    await fs.promises.rename(tmpPath, filePath);
  } catch (error) {
    await fs.promises.rm(tmpPath, { force: true }).catch(() => undefined);
    throw error;
  }
}
