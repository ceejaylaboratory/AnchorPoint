import { Request, Response, NextFunction } from 'express';
import { MulterError } from 'multer';
import {
  AppException,
  ApiProblem,
  ProblemTypes,
  ErrorCode,
  BadRequestError,
  ValidationError,
  NotFoundError,
  ConflictError,
  RateLimitError,
  ForbiddenError,
  UnauthorizedError,
  InternalServerError,
  ServiceUnavailableError,
} from '../../types/errors';
import { defaultsForStatus, getRequestId, normalizeErrorBody } from '../../utils/api-error';
import logger from '../../utils/logger';
import { AppError } from './error.middleware';

interface MappedError {
  status: number;
  type: string;
  code: string;
  detail: string;
  instance?: string;
  errors?: ApiProblem['errors'];
  details?: unknown;
}

/** Sends the shared error contract, together with the RFC 7807 members, as problem+json. */
function sendProblem(req: Request, res: Response, error: MappedError): void {
  const { status, type, code, detail, errors, details } = error;
  const problem = {
    type,
    title: code,
    status,
    detail,
    instance: error.instance ?? req.originalUrl,
    code,
    ...(errors ? { errors } : {}),
    ...(details !== undefined ? { details } : {}),
  };

  res.setHeader('Content-Type', 'application/problem+json');
  res.status(status).json(normalizeErrorBody(status, problem, getRequestId(req, res)));
}

/** Problem type for errors that only carry a status, e.g. AppError or body-parser failures. */
function problemTypeForStatus(status: number): string {
  switch (status) {
    case 401:
      return ProblemTypes.UNAUTHORIZED;
    case 403:
      return ProblemTypes.FORBIDDEN;
    case 404:
      return ProblemTypes.NOT_FOUND;
    case 409:
      return ProblemTypes.CONFLICT;
    case 429:
      return ProblemTypes.RATE_LIMIT_EXCEEDED;
    case 502:
    case 503:
    case 504:
      return ProblemTypes.SERVICE_UNAVAILABLE;
    default:
      return status >= 500 ? ProblemTypes.INTERNAL_SERVER_ERROR : ProblemTypes.BAD_REQUEST;
  }
}

function fromMulterError(err: MulterError): MappedError {
  const tooLarge = ['LIMIT_FILE_SIZE', 'LIMIT_FIELD_VALUE', 'LIMIT_FIELD_KEY'].includes(err.code);
  return {
    status: tooLarge ? 413 : 400,
    type: ProblemTypes.BAD_REQUEST,
    code: tooLarge ? 'PAYLOAD_TOO_LARGE' : 'INVALID_UPLOAD',
    detail: err.message,
  };
}

function fromPrismaError(prismaCode: string | undefined): MappedError | null {
  if (prismaCode === 'P2002') {
    return {
      status: 409,
      type: ProblemTypes.CONFLICT,
      code: ErrorCode.ALREADY_EXISTS,
      detail: 'A record with the specified unique fields already exists',
      errors: [{ message: 'Unique constraint violation', code: 'UNIQUE_CONSTRAINT' }],
    };
  }
  if (prismaCode === 'P2025') {
    return {
      status: 404,
      type: ProblemTypes.NOT_FOUND,
      code: ErrorCode.NOT_FOUND,
      detail: 'The requested record was not found',
    };
  }
  return null;
}

/** Client errors raised by Express itself: malformed JSON, oversized bodies, bad encodings. */
function fromHttpError(err: Error & { type?: string; status?: number }): MappedError | null {
  if (err.type === 'entity.parse.failed') {
    return {
      status: 400,
      type: ProblemTypes.BAD_REQUEST,
      code: 'INVALID_JSON',
      detail: 'The request body is not valid JSON',
    };
  }
  const status = err.status;
  if (typeof status !== 'number' || status < 400 || status > 499) {
    return null;
  }
  const { code, message } = defaultsForStatus(status);
  return { status, type: problemTypeForStatus(status), code, detail: message };
}

/** Maps errors with a known meaning; anything else is an unexpected failure. */
function mapKnownError(err: Error): MappedError | null {
  if (err instanceof AppException) {
    return {
      status: err.statusCode,
      type: err.type,
      code: err.code,
      detail: err.detail ?? err.message,
      instance: err.instance,
      errors: err.errors,
    };
  }

  if (err instanceof AppError) {
    return {
      status: err.statusCode,
      type: problemTypeForStatus(err.statusCode),
      code: err.code,
      detail: err.message,
      details: err.details,
    };
  }

  if (err instanceof MulterError) {
    return fromMulterError(err);
  }

  switch (err.name) {
    case 'ZodError': {
      const issues = (err as Error & {
        issues?: Array<{ path: Array<string | number>; message: string; code?: string }>;
      }).issues ?? [];
      return {
        status: 400,
        type: ProblemTypes.VALIDATION_ERROR,
        code: ErrorCode.VALIDATION_ERROR,
        detail: 'Validation failed for one or more fields',
        errors: issues.map((issue) => ({
          field: issue.path.join('.'),
          message: issue.message,
          code: issue.code || 'invalid',
        })),
      };
    }
    case 'JsonWebTokenError':
      return {
        status: 401,
        type: ProblemTypes.UNAUTHORIZED,
        code: ErrorCode.INVALID_TOKEN,
        detail: 'The provided token is invalid',
      };
    case 'TokenExpiredError':
      return {
        status: 401,
        type: ProblemTypes.UNAUTHORIZED,
        code: ErrorCode.TOKEN_EXPIRED,
        detail: 'The provided token has expired',
      };
    case 'PrismaClientKnownRequestError':
      return fromPrismaError((err as Error & { code?: string }).code);
    default:
      break;
  }

  const stripeType = (err as Error & { type?: string }).type;
  if (err.name === 'StripeError' || stripeType?.startsWith('Stripe')) {
    return {
      status: stripeType === 'card_error' || stripeType === 'invalid_request_error' ? 400 : 502,
      type: ProblemTypes.SERVICE_UNAVAILABLE,
      code: ErrorCode.EXTERNAL_SERVICE_ERROR,
      detail: 'Payment service temporarily unavailable',
    };
  }

  return fromHttpError(err);
}

/**
 * Global error handling middleware.
 * Every error leaves the API as `{ code, message, details?, requestId, error }`
 * plus the RFC 7807 Problem Details members. Only server faults are logged with
 * a stack trace, and none of that detail reaches clients in production.
 */
export const errorHandler = (
  err: Error | AppException,
  req: Request,
  res: Response,
  next: NextFunction
): void => {
  if (res.headersSent) {
    // The response has started (e.g. an SSE stream); let Express close it.
    next(err);
    return;
  }

  const mapped = mapKnownError(err);
  if (!mapped || mapped.status >= 500) {
    logger.error('Unhandled error', {
      error: err.message,
      stack: err.stack,
      path: req.path,
      method: req.method,
      requestId: getRequestId(req, res),
    });
  }

  sendProblem(
    req,
    res,
    mapped ?? {
      status: 500,
      type: ProblemTypes.INTERNAL_SERVER_ERROR,
      code: ErrorCode.INTERNAL_SERVER_ERROR,
      detail: err.name.startsWith('PrismaClient') ? 'Database operation failed' : err.message,
    },
  );
};

/**
 * Async handler wrapper to catch async errors and forward them to the error handler
 * @param fn - An async Express route handler
 */
export const asyncHandler = (
  fn: (req: Request, res: Response, next: NextFunction) => Promise<unknown>
) => {
  return (req: Request, res: Response, next: NextFunction) => {
    Promise.resolve(fn(req, res, next)).catch(next);
  };
};

/**
 * Not found handler for unmatched routes
 */
export const notFoundHandler = (req: Request, res: Response, _next: NextFunction): void => {
  sendProblem(req, res, {
    status: 404,
    type: ProblemTypes.NOT_FOUND,
    code: ErrorCode.NOT_FOUND,
    detail: `Cannot ${req.method} ${req.path}`,
  });
};

// Export error types for convenience
export {
  AppException,
  BadRequestError,
  ValidationError,
  NotFoundError,
  ConflictError,
  RateLimitError,
  ForbiddenError,
  UnauthorizedError,
  InternalServerError,
  ServiceUnavailableError,
};
