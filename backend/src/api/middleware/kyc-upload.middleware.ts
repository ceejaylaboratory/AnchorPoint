import type { NextFunction, Request, Response } from 'express';
import multer, { MulterError } from 'multer';
import { config } from '../../config/env';
import { DOCUMENT_FIELD_NAME } from '../schemas/sep12.schemas';
import { validateKycUpload } from '../../services/storage-provider.service';
import { discardStoredDocuments, storeDocument } from '../../services/upload-store.service';
import logger from '../../utils/logger';
import type { AuthRequest } from './auth.middleware';
import { createRateLimiter } from './rate-limit.middleware';
import { sanitizeValue } from './sanitize.middleware';

/**
 * Upload pipeline for `PUT /sep12/customer` (#1741). Documents are held in
 * memory until the type, the content and the rest of the request have all been
 * accepted, and are encrypted before they are written, so neither rejected nor
 * plain-text documents ever reach storage.
 */

const MAX_FILES = 2;

/** Accepted document types and the extension each is stored under. */
const DOCUMENT_EXTENSIONS: Record<string, string> = {
  'image/jpeg': '.jpg',
  'image/png': '.png',
  'application/pdf': '.pdf',
};
const ACCEPTED_TYPES = Object.keys(DOCUMENT_EXTENSIONS).join(', ');

const upload = multer({
  storage: multer.memoryStorage(),
  limits: {
    // The parser refuses files that reach the limit, so allow one byte more to
    // keep the documented maximum inclusive.
    fileSize: config.SEP12_MAX_FILE_SIZE_MB * 1024 * 1024 + 1,
    files: MAX_FILES,
    fields: 100,
    fieldSize: 10 * 1024,
    fieldNameSize: 100,
  },
});

const uploadedFiles = (req: Request) => (req.files as Express.Multer.File[] | undefined) ?? [];

/** Limits KYC writes per authenticated account rather than per IP address. */
export const kycUploadLimiter = createRateLimiter({
  windowMs: 15 * 60 * 1000,
  max: 30,
  message: 'Too many KYC submissions, please try again later.',
  keyPrefix: 'rl:kyc-upload:',
  keyGenerator: (req) => (req as AuthRequest).user?.publicKey ?? req.ip ?? 'unknown',
});

/** Reads a multipart body into memory, enforcing the size and count limits. */
export function parseKycUpload(req: Request, res: Response, next: NextFunction): void {
  upload.any()(req, res, (err: unknown) => {
    if (!err) {
      if (req.is('multipart/form-data')) {
        // The global sanitizer ran before this body existed.
        req.body = sanitizeValue({ ...req.body });
      }
      next();
      return;
    }

    if (err instanceof MulterError) {
      if (err.code === 'LIMIT_FILE_SIZE') {
        res.status(413).json({
          code: 'PAYLOAD_TOO_LARGE',
          error: `File exceeds maximum allowed size of ${config.SEP12_MAX_FILE_SIZE_MB} MB`,
        });
        return;
      }
      if (err.code === 'LIMIT_FIELD_VALUE') {
        res.status(413).json({ code: 'PAYLOAD_TOO_LARGE', error: 'A form field is too large' });
        return;
      }
      if (err.code === 'LIMIT_FILE_COUNT') {
        res.status(400).json({
          code: 'INVALID_UPLOAD',
          error: `Maximum ${MAX_FILES} files allowed per request`,
        });
        return;
      }
    }

    // With in-memory storage every other failure is a malformed multipart body.
    res.status(400).json({ code: 'INVALID_UPLOAD', error: 'The multipart body could not be read' });
  });
}

/**
 * Requires each file to declare an accepted type and to start with that type's
 * magic bytes, so a renamed executable or a mislabelled file is refused.
 */
export function validateKycDocuments(req: Request, res: Response, next: NextFunction): void {
  const seen = new Set<string>();
  for (const file of uploadedFiles(req)) {
    if (!DOCUMENT_FIELD_NAME.test(file.fieldname) || seen.has(file.fieldname)) {
      res.status(400).json({
        code: 'INVALID_UPLOAD',
        error: 'Each document needs its own valid field name',
      });
      return;
    }
    seen.add(file.fieldname);

    try {
      validateKycUpload(file.buffer, file.mimetype);
    } catch {
      res.status(415).json({
        code: 'UNSUPPORTED_MEDIA_TYPE',
        error: `File "${file.fieldname}" is not a supported document type, or its content does not match its type. Accepted types: ${ACCEPTED_TYPES}`,
      });
      return;
    }
  }
  next();
}

/** Refuses a submission for another account before anything is stored for it. */
export function requireOwnKycAccount(req: AuthRequest, res: Response, next: NextFunction): void {
  if (req.user && req.user.publicKey !== req.body?.account) {
    res.status(403).json({ error: 'Authenticated account does not match request account' });
    return;
  }
  next();
}

/**
 * Encrypts and stores the accepted documents, exposing them to the controller
 * as `{ [field]: [{ path }] }`. A failure removes whatever was already written;
 * so does a later error response, as nothing would reference the files then.
 */
export async function persistKycDocuments(
  req: Request,
  res: Response,
  next: NextFunction,
): Promise<void> {
  const files = uploadedFiles(req);
  const stored: Record<string, Array<{ path: string }>> = {};
  const storedPaths: string[] = [];

  try {
    for (const file of files) {
      const path = await storeDocument(
        file.buffer,
        file.fieldname,
        DOCUMENT_EXTENSIONS[file.mimetype],
      );
      storedPaths.push(path);
      stored[file.fieldname] = [{ path }];
    }
  } catch (error) {
    await discardStoredDocuments(storedPaths);
    logger.error('SEP-12 document storage failed', {
      account: (req as AuthRequest).user?.publicKey,
      error: error instanceof Error ? error.message : String(error),
    });
    res.status(500).json({ error: 'storage_provider_error' });
    return;
  }

  if (storedPaths.length > 0) {
    res.once('finish', () => {
      if (res.statusCode >= 400) {
        void discardStoredDocuments(storedPaths);
      }
    });
  }
  (req as unknown as { files: typeof stored }).files = stored;
  next();
}
