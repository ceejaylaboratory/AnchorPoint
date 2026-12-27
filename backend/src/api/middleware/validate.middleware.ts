import { Request, Response, NextFunction } from 'express';
import { ZodError, ZodType } from 'zod';
import { FieldIssue, getRequestId, toFieldIssues, validationErrorBody } from '../../utils/api-error';

export interface RequestSchemas {
  body?: ZodType;
  query?: ZodType;
  params?: ZodType;
  /** Checked only: headers are never replaced with the parsed value. */
  headers?: ZodType;
}

export interface ValidateOptions {
  /** Machine token to send as `error`, for SEP clients that match on it. */
  error?: string | ((issues: FieldIssue[]) => string);
  /** Legacy members some endpoints always include in failures, e.g. `{ success: false }`. */
  extra?: Record<string, unknown>;
}

/**
 * Validates request segments against Zod schemas before the handler runs and
 * replaces them with the parsed values, so members a schema does not declare
 * never reach the handler. Invalid input is answered with 400 and per-field
 * details in the shared error contract (#1743, #1744).
 */
export const validate = (schemas: RequestSchemas, options: ValidateOptions = {}) => {
  return async (req: Request, res: Response, next: NextFunction) => {
    try {
      if (schemas.headers) {
        await schemas.headers.parseAsync(req.headers);
      }
      if (schemas.params) {
        req.params = (await schemas.params.parseAsync(req.params)) as Request['params'];
      }
      if (schemas.query) {
        req.query = (await schemas.query.parseAsync(req.query)) as Request['query'];
      }
      if (schemas.body) {
        // A request without a body leaves `req.body` undefined on some paths.
        req.body = await schemas.body.parseAsync(req.body ?? {});
      }
    } catch (error) {
      if (error instanceof ZodError) {
        const token =
          typeof options.error === 'function' ? options.error(toFieldIssues(error)) : options.error;
        return res.status(400).json({
          ...options.extra,
          ...validationErrorBody(error, getRequestId(req, res), token),
        });
      }
      return next(error);
    }
    return next();
  };
};
