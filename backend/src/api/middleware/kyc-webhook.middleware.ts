import type { NextFunction, Request, Response } from 'express';
import { config } from '../../config/env';
import logger from '../../utils/logger';
import { webhookSignatureMiddleware } from './webhook-signature.middleware';

export const KYC_SIGNATURE_HEADER = 'x-kyc-signature';
export const KYC_TIMESTAMP_HEADER = 'x-kyc-timestamp';
/** Persona sends `t=<unix seconds>,v1=<hex>` over the same signed payload. */
const PERSONA_SIGNATURE_HEADER = 'persona-signature';

/**
 * Authenticates KYC provider callbacks (#1742): HMAC-SHA256 over
 * `<timestamp>.<raw body>`, compared in constant time, with a five-minute
 * replay window. Refuses everything when no secret is configured, whichever
 * provider is active. See docs/WEBHOOK_SIGNATURES.md.
 */
export function kycWebhookSignatureMiddleware(
  req: Request,
  res: Response,
  next: NextFunction,
): void {
  const secret = config.KYC_WEBHOOK_SECRET;
  if (!secret) {
    logger.error('KYC_WEBHOOK_SECRET is not configured; rejecting KYC webhook');
    res.status(401).json({ error: 'webhook_secret_not_configured' });
    return;
  }

  const signatureHeader =
    req.headers[KYC_SIGNATURE_HEADER] === undefined && req.headers[PERSONA_SIGNATURE_HEADER]
      ? PERSONA_SIGNATURE_HEADER
      : KYC_SIGNATURE_HEADER;

  webhookSignatureMiddleware({
    secrets: secret,
    signatureHeader,
    timestampHeader: KYC_TIMESTAMP_HEADER,
  })(req, res, next);
}
