import { randomUUID } from 'node:crypto';
import type { Request, Response } from 'express';
import type { ZodError } from 'zod';

/**
 * The error contract shared by every endpoint (#1743):
 *
 *   { code, message, details?, requestId, error }
 *
 * `error` repeats the failure as a plain string because the SEP specifications
 * require that member and existing clients read it.
 */
export interface ApiErrorBody {
  code: string;
  message: string;
  details?: unknown;
  requestId: string;
  error: string;
}

export interface FieldIssue {
  /** Dotted path of the offending field, e.g. `pairs.0.sell_asset`. */
  field: string;
  path: Array<string | number>;
  message: string;
}

const STATUS_DEFAULTS: Record<number, { code: string; message: string }> = {
  400: { code: 'BAD_REQUEST', message: 'The request is invalid' },
  401: { code: 'UNAUTHORIZED', message: 'Authentication is required' },
  403: { code: 'FORBIDDEN', message: 'You are not allowed to perform this action' },
  404: { code: 'NOT_FOUND', message: 'The requested resource was not found' },
  409: { code: 'CONFLICT', message: 'The request conflicts with the current state' },
  410: { code: 'GONE', message: 'The requested resource is no longer available' },
  413: { code: 'PAYLOAD_TOO_LARGE', message: 'The request body is too large' },
  415: { code: 'UNSUPPORTED_MEDIA_TYPE', message: 'The media type is not supported' },
  422: { code: 'UNPROCESSABLE_ENTITY', message: 'The request could not be processed' },
  429: { code: 'RATE_LIMIT_EXCEEDED', message: 'Too many requests, please try again later' },
  500: { code: 'INTERNAL_SERVER_ERROR', message: 'An unexpected error occurred' },
  502: { code: 'BAD_GATEWAY', message: 'An upstream service returned an invalid response' },
  503: { code: 'SERVICE_UNAVAILABLE', message: 'The service is temporarily unavailable' },
  504: { code: 'GATEWAY_TIMEOUT', message: 'An upstream service timed out' },
};

export function defaultsForStatus(status: number): { code: string; message: string } {
  return STATUS_DEFAULTS[status] ?? STATUS_DEFAULTS[status >= 500 ? 500 : 400];
}

/** Machine tokens such as `invalid_client_domain` or `STORAGE_PROVIDER_ERROR`. */
const MACHINE_TOKEN = /^[A-Za-z][A-Za-z0-9]*(?:_[A-Za-z0-9]+)+$/;

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

const text = (value: unknown): string | undefined =>
  typeof value === 'string' && value.trim().length > 0 ? value : undefined;

const humanize = (token: string): string => {
  const words = token.toLowerCase().replace(/_/g, ' ');
  return words.charAt(0).toUpperCase() + words.slice(1);
};

/** Ids are echoed into headers and logs, so only a conservative charset is accepted. */
const SAFE_REQUEST_ID = /^[A-Za-z0-9._-]{1,128}$/;

/** Returns the request's correlation id, assigning one on first use. */
export function getRequestId(req: Request | undefined, res: Response): string {
  const locals = (res.locals ??= {});
  if (typeof locals.requestId === 'string') {
    return locals.requestId;
  }
  const supplied = req?.headers?.['x-request-id'];
  const requestId =
    typeof supplied === 'string' && SAFE_REQUEST_ID.test(supplied) ? supplied : randomUUID();
  locals.requestId = requestId;
  return requestId;
}

/** True for payloads that describe a failure, as opposed to e.g. a 503 health report. */
export function isErrorPayload(body: unknown): body is Record<string, unknown> {
  return (
    isRecord(body) &&
    ('error' in body || 'message' in body || 'detail' in body || body.success === false)
  );
}

/** Fails closed: an unset or unknown NODE_ENV is treated like production. */
const exposesServerErrors = () => ['development', 'test'].includes(process.env.NODE_ENV ?? '');

/** Members that never carry free text and are therefore kept on a production 5xx. */
const SAFE_SERVER_ERROR_MEMBERS = ['status', 'success', 'valid', 'type', 'title', 'instance'];

/**
 * Adds the shared error members to whatever a handler produced. Members the
 * handler already set are kept, so clients of the older shapes keep working.
 *
 * Outside development and test, 5xx bodies are reduced to a stable code and a generic message:
 * driver errors, SQL, file paths and provider responses must not reach clients.
 */
export function normalizeErrorBody(
  status: number,
  body: Record<string, unknown>,
  requestId: string,
): Record<string, unknown> & ApiErrorBody {
  const defaults = defaultsForStatus(status);
  const nested = isRecord(body.error) ? body.error : undefined;
  const errorText = text(body.error);
  const token = errorText && MACHINE_TOKEN.test(errorText) ? errorText : undefined;

  const code =
    text(body.code) ?? text(nested?.code) ?? (token ? token.toUpperCase() : defaults.code);

  if (status >= 500 && !exposesServerErrors()) {
    const message = token ? humanize(token) : defaults.message;
    const kept = Object.fromEntries(
      SAFE_SERVER_ERROR_MEMBERS.filter((key) => key in body).map((key) => [key, body[key]]),
    );
    return {
      ...kept,
      ...('detail' in body ? { detail: message } : {}),
      code,
      message,
      requestId,
      error: token ?? message,
    };
  }

  const message =
    text(body.message) ??
    text(nested?.message) ??
    text(body.detail) ??
    (token ? humanize(token) : errorText) ??
    defaults.message;
  const details = body.details ?? nested?.details ?? body.errors;

  const { stack: _stack, ...rest } = body;
  return {
    ...rest,
    code,
    message,
    ...(details !== undefined ? { details } : {}),
    requestId,
    error: errorText ?? message,
  };
}

export function toFieldIssues(error: Pick<ZodError, 'issues'>): FieldIssue[] {
  return error.issues.map((issue) => {
    const path = issue.path.map((part) => (typeof part === 'number' ? part : String(part)));
    return { field: path.join('.'), path, message: issue.message };
  });
}

/**
 * Body for a rejected request. `error` names the first problem, or carries the
 * machine token a SEP client expects when the route defines one.
 */
export function validationErrorBody(
  error: Pick<ZodError, 'issues'>,
  requestId: string,
  errorToken?: string,
): ApiErrorBody {
  const details = toFieldIssues(error);
  return {
    code: 'VALIDATION_ERROR',
    message: 'Validation failed',
    details,
    requestId,
    error: errorToken ?? details[0]?.message ?? 'Validation failed',
  };
}
