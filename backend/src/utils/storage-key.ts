/**
 * Generates a deterministic storage path for SEP-12 uploads.
 * Format: {account}/{fieldName}/{uploadId}
 *
 * All segments are sanitized server-side to prevent path traversal and
 * injection of user-controlled path separators.
 */

const SEGMENT_PATTERN = /^[A-Za-z0-9._-]+$/;

function sanitizeSegment(value: string, label: string): string {
  if (typeof value !== 'string') {
    throw new Error(`Invalid storage key segment (${label}): must be a string`);
  }

  const trimmed = value.trim();

  if (trimmed.length === 0) {
    throw new Error(`Invalid storage key segment (${label}): must not be empty`);
  }

  // Reject traversal markers and any path separators outright.
  if (
    trimmed === '.' ||
    trimmed === '..' ||
    trimmed.includes('/') ||
    trimmed.includes('\\') ||
    trimmed.includes('\0')
  ) {
    throw new Error(
      `Invalid storage key segment (${label}): path traversal or separators are not allowed`,
    );
  }

  if (!SEGMENT_PATTERN.test(trimmed)) {
    throw new Error(
      `Invalid storage key segment (${label}): contains disallowed characters`,
    );
  }

  return trimmed;
}

export function generateStorageKey(
  account: string,
  fieldName: string,
  uploadId: string,
): string {
  const safeAccount = sanitizeSegment(account, 'account');
  const safeFieldName = sanitizeSegment(fieldName, 'fieldName');
  const safeUploadId = sanitizeSegment(uploadId, 'uploadId');

  return `${safeAccount}/${safeFieldName}/${safeUploadId}`;
}