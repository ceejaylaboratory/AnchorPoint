import { z } from 'zod';
import {
  assetCode,
  dateString,
  decimalAmount,
  integerString,
  optionalString,
  resourceId,
  stellarPublicKey,
  transactionXdr,
} from './common.schemas';

// ── Relayer ──────────────────────────────────────────────────────────────────

// Every member is part of the signed approval message, so values must reach the
// service exactly as received: validate them, never trim or convert.
export const relayerApprovalBodySchema = z.strictObject({
  userPublicKey: stellarPublicKey('userPublicKey'),
  spenderPublicKey: stellarPublicKey('spenderPublicKey'),
  amount: decimalAmount('amount'),
  assetCode: assetCode('assetCode').optional(),
  assetIssuer: stellarPublicKey('assetIssuer').optional(),
  nonce: resourceId('nonce'),
  expiry: z
    .number({
      error: (issue) => (issue.input === undefined ? 'expiry is required' : 'expiry must be a number'),
    })
    .int('expiry must be an integer')
    .positive('expiry must be a positive timestamp'),
  signature: z
    .string({ error: 'signature is required' })
    .min(1, 'signature is required')
    .max(512, 'signature is too long'),
});

export const relayerSubmitBodySchema = z.strictObject({
  signedTransactionXdr: transactionXdr('signedTransactionXdr'),
  networkPassphrase: z
    .string({ error: 'networkPassphrase is required' })
    .min(1, 'networkPassphrase is required')
    .max(128),
});

export const relayerFeeBumpBodySchema = z.strictObject({
  transactionXdr: transactionXdr('transactionXdr'),
  networkPassphrase: optionalString('networkPassphrase', 128),
  maxFee: z.number('maxFee must be a number').int().positive('maxFee must be positive').optional(),
});

export const relayerFeeEstimateQuerySchema = z.object({
  multiplier: decimalAmount('multiplier')
    .refine((value) => Number(value) <= 100, { message: 'multiplier must be at most 100' })
    .optional(),
});

// ── Batch payments ───────────────────────────────────────────────────────────

const MAX_BATCH_PAYMENTS = 100;
const MAX_CHUNKED_PAYMENTS = 10_000;

const paymentSchema = z.strictObject({
  destination: stellarPublicKey('destination'),
  amount: decimalAmount('amount'),
  assetCode: assetCode('assetCode').optional(),
  assetIssuer: stellarPublicKey('assetIssuer').optional(),
  memo: optionalString('memo', 88),
});

const signingKeyFields = {
  sourceSecretKey: optionalString('sourceSecretKey', 128),
  encryptedKey: z.unknown().optional(),
  keyId: optionalString('keyId'),
};

const requireSigningKey = (body: {
  sourceSecretKey?: string;
  encryptedKey?: unknown;
  keyId?: string;
}) => Boolean(body.sourceSecretKey || body.encryptedKey || body.keyId);

const SIGNING_KEY_REQUIRED = {
  message: 'One of sourceSecretKey, encryptedKey, or keyId is required',
};

const payments = (name: string, max: number) =>
  z
    .array(paymentSchema, `${name} array is required`)
    .min(1, `${name} array cannot be empty`)
    .max(max, `Maximum ${max} payments per request`);

export const batchPaymentsBodySchema = z
  .strictObject({
    payments: payments('payments', MAX_BATCH_PAYMENTS),
    ...signingKeyFields,
    baseFee: z.number().int().min(100).max(10_000_000).optional(),
    timeoutInSeconds: z.number().int().min(1).max(3600).optional(),
    dry_run: z.boolean().optional(),
  })
  .refine(requireSigningKey, SIGNING_KEY_REQUIRED);

export const chunkedBatchPaymentsBodySchema = z
  .strictObject({
    payments: payments('payments', MAX_CHUNKED_PAYMENTS),
    ...signingKeyFields,
    chunkSize: z.number().int().min(1).max(MAX_BATCH_PAYMENTS).optional(),
  })
  .refine(requireSigningKey, SIGNING_KEY_REQUIRED);

export const retryPaymentsBodySchema = z
  .strictObject({
    failedPayments: z
      .array(z.unknown(), 'failedPayments array is required')
      .min(1, 'failedPayments array cannot be empty')
      .max(MAX_CHUNKED_PAYMENTS),
    ...signingKeyFields,
  })
  .refine(requireSigningKey, SIGNING_KEY_REQUIRED);

// ── Recurring payments ───────────────────────────────────────────────────────

export const recurringPaymentBodySchema = z.strictObject({
  destination: stellarPublicKey('destination'),
  assetCode: assetCode('assetCode'),
  amount: decimalAmount('amount'),
  // The expression itself is validated by the scheduling service.
  cron: z.string({ error: 'cron is required' }).min(1, 'cron is required').max(100),
});

export const recurringPaymentStatusBodySchema = z.strictObject({
  status: z.enum(['ACTIVE', 'PAUSED', 'CANCELLED']),
});

// ── Fees and reports ─────────────────────────────────────────────────────────

export const feeEstimateQuerySchema = z.object({
  operations: integerString('operations', { min: 1, max: 100 }).optional(),
});

export const feeCalculateQuerySchema = z.object({
  asset: assetCode('asset'),
  amount: decimalAmount('amount', { allowZero: true }),
  timestamp: dateString('timestamp').optional(),
  created_at: dateString('created_at').optional(),
  effective_at: dateString('effective_at').optional(),
});

const reportFormat = z
  .string()
  .regex(/^(json|pdf)$/i, 'Invalid format. Use JSON or PDF')
  .optional();
const reportMonth = {
  year: integerString('year', { min: 2015, max: 9999 }).optional(),
  month: integerString('month', { min: 1, max: 12 }).optional(),
};

export const dailyReportQuerySchema = z.object({
  date: dateString('date').optional(),
  format: reportFormat,
});

export const monthlyReportQuerySchema = z.object({ ...reportMonth, format: reportFormat });

export const reportHistoryQuerySchema = z.object({
  type: z.enum(['DAILY', 'MONTHLY']).optional(),
  limit: integerString('limit', { min: 1, max: 500 }).optional(),
});

// ── Contract events ──────────────────────────────────────────────────────────

export const eventsQuerySchema = z.object({
  contractId: resourceId('contractId').optional(),
  type: optionalString('type', 64),
  limit: integerString('limit', { min: 1, max: 1000 }).optional(),
  offset: integerString('offset').optional(),
});

// ── Dynamic configuration ────────────────────────────────────────────────────

export const configVersionParamsSchema = z.object({
  version: integerString('version', { min: 1, max: 2_147_483_647 }),
});

export const configAuditLogsQuerySchema = z.object({
  action: z.enum(['CONFIG_UPDATE', 'CONFIG_UI_UPDATE', 'CONFIG_ROLLBACK']).optional(),
  actorId: optionalString('actorId', 128),
  limit: integerString('limit', { min: 1, max: 200 }).optional(),
  offset: integerString('offset').optional(),
});

// ── API keys ─────────────────────────────────────────────────────────────────

export const createApiKeyBodySchema = z.strictObject({
  tier: z.enum(['Free', 'Pro', 'Enterprise'], 'Invalid tier. Must be one of: Free, Pro, Enterprise'),
});

export const rotateApiKeyBodySchema = z.strictObject({
  keyId: resourceId('keyId'),
  overlapDays: z.number().int().min(0).max(90).optional(),
});
