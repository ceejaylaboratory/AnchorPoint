import { S3Client, HeadObjectCommand, GetObjectCommand } from '@aws-sdk/client-s3';
import { getSignedUrl } from '@aws-sdk/s3-request-presigner';
import logger from '../utils/logger';
import { UploadStorageError, isStorageNotFoundError } from './upload-store.service';

/**
 * Default lifetime (in seconds) for signed download URLs.
 * Short expiry limits the blast radius of a leaked URL.
 */
export const DEFAULT_SIGNED_URL_EXPIRY_SECONDS = 300;

/**
 * Maximum allowed lifetime (in seconds) for signed download URLs.
 */
export const MAX_SIGNED_URL_EXPIRY_SECONDS = 900;

/**
 * Validates a storage key to prevent path traversal and other unsafe patterns.
 * Keys must be relative, non-empty, and must not contain traversal segments,
 * absolute prefixes, backslashes, or control characters.
 *
 * @param key - The storage key to validate.
 * @throws {UploadStorageError} When the key is unsafe.
 */
export function assertSafeStorageKey(key: string): void {
  if (typeof key !== 'string' || key.trim().length === 0) {
    throw new UploadStorageError('validateKey', new Error('Storage key must be a non-empty string'));
  }

  if (key.startsWith('/') || key.startsWith('\\') || /^[a-zA-Z]:/.test(key)) {
    throw new UploadStorageError('validateKey', new Error('Storage key must be relative'));
  }

  if (key.includes('\\') || key.includes('\0')) {
    throw new UploadStorageError('validateKey', new Error('Storage key contains invalid characters'));
  }

  const segments = key.split('/');
  for (const segment of segments) {
    if (segment === '' || segment === '.' || segment === '..') {
      throw new UploadStorageError('validateKey', new Error('Storage key contains invalid path segments'));
    }
  }
}

/**
 * StorageProvider handles operations related to object storage (e.g. AWS S3 / MinIO).
 */
export class StorageProvider {
  private s3Client: S3Client;
  private bucketName: string;

  /**
   * Constructs the StorageProvider.
   *
   * @param bucketName - The name of the S3 bucket to query (defaults to environment variable AWS_BUCKET_NAME or 'anchorpoint-kyc-files')
   * @param s3Client - An optional pre-configured S3Client instance (useful for testing/dependency injection)
   */
  constructor(bucketName?: string, s3Client?: S3Client) {
    this.bucketName = bucketName || process.env.AWS_BUCKET_NAME || 'anchorpoint-kyc-files';
    this.s3Client = s3Client || new S3Client({
      region: process.env.AWS_REGION || 'us-east-1',
      endpoint: process.env.AWS_ENDPOINT,
      forcePathStyle: process.env.AWS_FORCE_PATH_STYLE === 'true',
    });
  }

  /**
   * Verifies if an object exists in the storage bucket using a light metadata query (HEAD request).
   * Does NOT download file content.
   * A missing object resolves to false. Any other S3 failure (e.g. AccessDenied
   * from misconfigured credentials, network errors) is rethrown as an
   * {@link UploadStorageError} so callers do not mistake it for a missing upload.
   *
   * @param key - The key (path) of the object in S3.
   * @returns A promise that resolves to true if the object exists, or false if it does not.
   * @throws {UploadStorageError} When S3 fails for a reason other than "not found".
   */
  public async objectExists(key: string): Promise<boolean> {
    if (!key) {
      logger.warn('StorageProvider.objectExists called with an empty or undefined key');
      return false;
    }

    assertSafeStorageKey(key);

    try {
      const command = new HeadObjectCommand({
        Bucket: this.bucketName,
        Key: key,
      });

      await this.s3Client.send(command);
      logger.info(`Object confirmed to exist: ${key}`);
      return true;
    } catch (error: unknown) {
      if (isStorageNotFoundError(error)) {
        logger.info(`Object not found in storage (graceful check): ${key}`);
        return false;
      }

      logger.error(`Error querying object metadata for key "${key}":`, error);
      throw new UploadStorageError('objectExists', error);
    }
  }

  /**
   * Generates a short-lived signed URL scoped to a single object.
   * The key is validated to prevent path traversal, and the expiry is clamped
   * to a safe maximum so callers cannot issue long-lived URLs.
   *
   * @param key - The storage key of the object to sign.
   * @param expiresInSeconds - Requested lifetime in seconds (defaults to 300, max 900).
   * @returns A promise resolving to the signed URL string.
   * @throws {UploadStorageError} When the key is unsafe or signing fails.
   */
  public async getSignedDownloadUrl(
    key: string,
    expiresInSeconds: number = DEFAULT_SIGNED_URL_EXPIRY_SECONDS,
  ): Promise<string> {
    assertSafeStorageKey(key);

    const requested = Number.isFinite(expiresInSeconds) ? Math.floor(expiresInSeconds) : DEFAULT_SIGNED_URL_EXPIRY_SECONDS;
    const expiry = Math.min(Math.max(requested, 1), MAX_SIGNED_URL_EXPIRY_SECONDS);

    try {
      const command = new GetObjectCommand({
        Bucket: this.bucketName,
        Key: key,
      });

      const url = await getSignedUrl(this.s3Client, command, { expiresIn: expiry });
      logger.info(`Generated signed URL for key "${key}" with expiry ${expiry}s`);
      return url;
    } catch (error: unknown) {
      logger.error(`Error generating signed URL for key "${key}":`, error);
      throw new UploadStorageError('getSignedDownloadUrl', error);
    }
  }
}
