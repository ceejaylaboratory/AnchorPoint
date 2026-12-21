import { NextFunction, Request, Response } from 'express';

export const API_CURRENT_VERSION = 'v1';
export const API_DEPRECATION_SUNSET = 'Wed, 30 Jun 2027 00:00:00 GMT';

/**
 * Sets `X-API-Version` on versioned `/api/v1` and `/v1` responses.
 */
export function apiVersionMiddleware(_req: Request, res: Response, next: NextFunction): void {
  res.setHeader('X-API-Version', API_CURRENT_VERSION);
  next();
}

/**
 * Marks legacy unversioned `/api/*` endpoints as deprecated while keeping them
 * operational during the transition window.
 */
export function legacyApiDeprecationMiddleware(req: Request, res: Response, next: NextFunction): void {
  res.setHeader('Deprecation', 'true');
  res.setHeader('Sunset', API_DEPRECATION_SUNSET);
  res.setHeader('X-API-Version', API_CURRENT_VERSION);
  const successor = req.originalUrl.replace(/^\/api(?=\/|$)/, `/api/${API_CURRENT_VERSION}`);
  res.setHeader('Link', `<${successor}>; rel="successor-version"`);
  next();
}
