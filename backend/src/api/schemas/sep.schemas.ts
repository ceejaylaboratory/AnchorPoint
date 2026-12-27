import { z } from 'zod';
import type { FieldIssue } from '../../utils/api-error';
import {
  assetCode,
  assetIdentifier,
  decimalAmount,
  decimalAmountOrNumber,
  httpsUrl,
  integerString,
  languageTag,
  memoType,
  optionalString,
  resourceId,
  stellarPublicKey,
  webUrl,
} from './common.schemas';

// ── SEP-6 ────────────────────────────────────────────────────────────────────

const transferType = z.enum(['bank_account', 'crypto', 'cash', 'wire', 'mobile_money']);

const checkMemo = (
  { memo, memo_type }: { memo?: string; memo_type?: 'text' | 'id' | 'hash' },
  ctx: z.RefinementCtx,
) => {
  const fail = (message: string) => ctx.addIssue({ code: 'custom', path: ['memo'], message });
  if (!memo) return;
  if (memo_type === 'id' && !/^\d+$/.test(memo)) {
    fail('memo must be a positive integer string when memo_type is id');
  }
  if (memo_type === 'text' && Buffer.byteLength(memo, 'utf8') > 28) {
    fail('memo must be at most 28 bytes when memo_type is text');
  }
};

const sep6TransferFields = {
  asset_code: assetCode(),
  /** Stellar account receiving the deposit or initiating the withdrawal. */
  account: stellarPublicKey('account').optional(),
  amount: decimalAmount('amount').optional(),
  type: transferType.optional(),
  location_id: optionalString('location_id'),
  memo: optionalString('memo', 88),
  memo_type: memoType.optional(),
  /** URL the anchor should POST status updates to (SEP-6 §4.1). */
  callback_url: httpsUrl('callback_url').optional(),
  lang: languageTag.optional(),
};

export const sep6DepositQuerySchema = z
  .object({
    ...sep6TransferFields,
    email_address: z.email('email_address must be a valid email').max(254).optional(),
    first_name: optionalString('first_name'),
    last_name: optionalString('last_name'),
  })
  .superRefine(checkMemo);

export const sep6WithdrawQuerySchema = z
  .object({
    ...sep6TransferFields,
    dest: z.string({ error: 'dest is required' }).min(1, 'dest is required').max(256),
    dest_extra: optionalString('dest_extra'),
  })
  .superRefine(checkMemo);

export const transactionLookupQuerySchema = z.object({
  id: resourceId('id').optional(),
  stellar_transaction_id: resourceId('stellar_transaction_id').optional(),
  external_transaction_id: optionalString('external_transaction_id', 128),
});

export const sep6TransactionsQuerySchema = z.object({
  asset_code: assetCode().optional(),
  limit: integerString('limit', { min: 1, max: 200 }).optional(),
  paging_id: resourceId('paging_id').optional(),
  no_older_than: z.iso.datetime({ offset: true, error: 'no_older_than must be an ISO 8601 date-time' }).optional(),
});

// ── SEP-24 ───────────────────────────────────────────────────────────────────

export const sep24FeeQuerySchema = z.object({
  asset_code: assetCode(),
  operation: z.enum(['deposit', 'withdrawal'], 'operation must be deposit or withdrawal'),
  amount: decimalAmount('amount', { allowZero: true }),
});

export const sep24StreamQuerySchema = z.object({
  id: z
    .string({ error: 'id query parameter is required' })
    .regex(/^[A-Za-z0-9_-]{1,128}$/, 'id is not a valid identifier'),
});

export const sep24InteractiveBodySchema = z.object({
  asset_code: assetCode(),
  asset_issuer: stellarPublicKey('asset_issuer').optional(),
  account: stellarPublicKey('account').optional(),
  amount: decimalAmountOrNumber('amount').optional(),
  lang: languageTag.optional(),
  quote_id: resourceId('quote_id').optional(),
  redirect_url: webUrl('redirect_url').optional(),
  on_change_callback: httpsUrl('on_change_callback').optional(),
  callback: httpsUrl('callback').optional(),
  memo: optionalString('memo', 88),
  memo_type: memoType.optional(),
  /** Client-chosen id for this submission; retries must repeat it. */
  nonce: resourceId('nonce').optional(),
});

const SEP24_STATUSES = [
  'incomplete',
  'pending_user_transfer_start',
  'pending_user_transfer_complete',
  'pending_external',
  'pending_anchor',
  'on_hold',
  'pending_stellar',
  'pending_trust',
  'pending_user',
  'completed',
  'refunded',
  'expired',
  'no_market',
  'too_small',
  'too_large',
  'error',
];

const sep24Status = (name: string) =>
  z
    .string({ error: `${name} is required` })
    .refine((value) => SEP24_STATUSES.includes(value.toLowerCase()), {
      message: `${name} is not a valid SEP-24 status`,
    });

export const sep24StatusBodySchema = z.strictObject({
  status: sep24Status('status'),
  previous_status: sep24Status('previous_status').optional(),
  callback: httpsUrl('callback').optional(),
  claimable_balance_id: resourceId('claimable_balance_id').optional(),
});

// ── SEP-31 ───────────────────────────────────────────────────────────────────

const partyInfo = (name: string) =>
  z
    .record(z.string().max(64), z.string().max(1024), `${name} is required`)
    .refine((info) => Object.keys(info).length <= 50, { message: `${name} has too many fields` });

export const sep31CreateTransactionBodySchema = z.strictObject({
  asset_code: assetCode(),
  asset_issuer: stellarPublicKey('asset_issuer').optional(),
  amount: decimalAmount('amount'),
  sender_info: partyInfo('sender_info'),
  receiver_info: partyInfo('receiver_info'),
  callback: httpsUrl('callback').optional(),
  /** SEP-38 quote; existence and expiry are checked in the service layer. */
  quote_id: z.uuid('quote_id must be a valid UUID').optional(),
});

// ── SEP-38 ───────────────────────────────────────────────────────────────────

// Quotes may price assets such as ETH, which has 18 decimal places.
const QUOTE_DECIMALS = { maxDecimals: 18 };

const assetPair = {
  source_asset: assetIdentifier('source_asset'),
  destination_asset: assetIdentifier('destination_asset'),
};

export const sep38PriceQuerySchema = z.object({
  ...assetPair,
  source_amount: decimalAmount('source_amount', QUOTE_DECIMALS),
  context: optionalString('context', 64),
});

export const sep38QuoteBodySchema = z.strictObject({
  ...assetPair,
  source_amount: decimalAmountOrNumber('source_amount', QUOTE_DECIMALS),
  context: optionalString('context', 64),
});

export const sep38HistoryQuerySchema = z.object(assetPair);

export const sep38PriceHistoryQuerySchema = z.object({
  ...assetPair,
  hours: integerString('hours', { min: 1, max: 168 }).optional(),
});

/** Keeps the `error` token these endpoints have always used for absent parameters. */
export const sep38ErrorToken = (issues: FieldIssue[]): string =>
  issues.some((issue) => issue.message.endsWith('is required'))
    ? 'missing_required_params'
    : 'invalid_request';

// ── SEP-40 ───────────────────────────────────────────────────────────────────

export const sep40RatesBodySchema = z.strictObject({
  pairs: z
    .array(
      z.object({
        sell_asset: assetIdentifier('sell_asset'),
        buy_asset: assetIdentifier('buy_asset'),
      }),
      'pairs must be an array of asset pairs',
    )
    .min(1, 'pairs must contain at least one asset pair')
    .max(50, 'pairs must contain at most 50 asset pairs'),
});
