import type { NextFunction, Request, Response } from 'express';
import { getRequestId, isErrorPayload, normalizeErrorBody } from '../../utils/api-error';

/**
 * Assigns the request id, echoes it as `X-Request-Id`, and makes every JSON
 * error sent downstream conform to the shared contract (#1743).
 *
 * Hooking `res.json` covers the many handlers that respond directly instead of
 * throwing; thrown errors reach the same formatter through the error handler.
 * Mount it before any other middleware that can respond.
 */
export function requestContextMiddleware(req: Request, res: Response, next: NextFunction): void {
  const requestId = getRequestId(req, res);
  res.setHeader('X-Request-Id', requestId);

  const sendJson = res.json.bind(res);
  res.json = (body?: unknown) =>
    sendJson(
      res.statusCode >= 400 && isErrorPayload(body)
        ? normalizeErrorBody(res.statusCode, body, requestId)
        : body,
    );

  next();
}
