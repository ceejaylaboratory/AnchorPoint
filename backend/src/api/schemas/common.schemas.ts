import BigNumber from 'bignumber.js';
import { z } from 'zod';
import { isValidStellarPublicKey } from '../../utils/stellar-address';

/** Zod building blocks shared by the public API request schemas (#1744). */

/** Largest amount Stellar can represent: int64 max stroops at 7 decimal places. */
const MAX_STELLAR_AMOUNT = new BigNumber('922337203685.4775807');

/** A required, non-blank string with an upper bound. */
export const requiredString = (name: string, max = 256) =>
  z
    .string({ error: `${name} is required` })
    .trim()
    .min(1, `${name} is required`)
    .max(max, `${name} must be at most ${max} characters`);

/** A bounded optional string. */
export const optionalString = (name: string, max = 256) =>
  z.string(`${name} must be a string`).max(max, `${name} must be at most ${max} characters`).optional();

export const stellarPublicKey = (name = 'account') =>
  z
    .string({ error: `${name} is required` })
    .min(1, `${name} is required`)
    .refine(isValidStellarPublicKey, { message: `${name} must be a valid Stellar public key` });

interface AmountOptions {
  /** Stellar amounts carry 7 decimal places; off-chain quotes may need more. */
  maxDecimals?: number;
  allowZero?: boolean;
}

/**
 * A plain decimal string: no sign, exponent or thousands separator. Amounts stay
 * strings end to end so no precision is lost to floating point.
 */
export const decimalAmount = (
  name = 'amount',
  { maxDecimals = 7, allowZero = false }: AmountOptions = {},
) =>
  z
    .string({
      error: (issue) =>
        issue.input === undefined ? `${name} is required` : `${name} must be a decimal string`,
    })
    .superRefine((value, ctx) => {
      const fail = (message: string) => ctx.addIssue({ code: 'custom', message });
      if (value === '') return fail(`${name} is required`);
      if (value.length > 40 || !/^\d+(\.\d+)?$/.test(value)) {
        return fail(`${name} must be a ${allowZero ? 'non-negative' : 'positive'} decimal number`);
      }
      const amount = new BigNumber(value);
      if ((value.split('.')[1] ?? '').length > maxDecimals) {
        return fail(`${name} must have at most ${maxDecimals} decimal places`);
      }
      if (!allowZero && amount.isZero()) return fail(`${name} must be greater than 0`);
      if (amount.gt(MAX_STELLAR_AMOUNT)) return fail(`${name} exceeds the maximum Stellar amount`);
    });

/** {@link decimalAmount} for JSON bodies where existing clients also send plain numbers. */
export const decimalAmountOrNumber = (name = 'amount', options?: AmountOptions) =>
  z.preprocess(
    (value) => (typeof value === 'number' ? new BigNumber(value).toFixed() : value),
    decimalAmount(name, options),
  );

/** Classic Stellar asset code: 1-12 alphanumeric characters. */
export const assetCode = (name = 'asset_code') =>
  z
    .string({ error: `${name} is required` })
    .min(1, `${name} is required`)
    .regex(/^[A-Za-z0-9]{1,12}$/, `${name} must be 1-12 alphanumeric characters`);

/** An asset code, `CODE:ISSUER`, or a SEP-38 identifier (`stellar:USDC:G...`, `iso4217:USD`). */
export const assetIdentifier = (name: string) =>
  z
    .string({ error: `${name} is required` })
    .min(1, `${name} is required`)
    .max(128, `${name} must be at most 128 characters`)
    .regex(/^[A-Za-z0-9]+(:[A-Za-z0-9]+){0,2}$/, `${name} is not a valid asset identifier`);

/** Opaque record id used in paths: UUIDs, cuids and Stellar hashes all match. */
export const resourceId = (name = 'id') =>
  z
    .string({ error: `${name} is required` })
    .regex(/^[A-Za-z0-9_-]{1,128}$/, `${name} is not a valid identifier`);

export const idParams = (name = 'id') => z.object({ [name]: resourceId(name) });

/** Base64 transaction envelope. */
export const transactionXdr = (name: string) =>
  z
    .string({ error: `${name} is required` })
    .min(1, `${name} is required`)
    .max(100_000, `${name} is too large`);

/** Integer query-string value kept as a string, since controllers parse it themselves. */
export const integerString = (name: string, { min = 0, max = Number.MAX_SAFE_INTEGER } = {}) =>
  z
    .string()
    .regex(/^\d{1,16}$/, `${name} must be an integer`)
    .refine((value) => Number(value) >= min && Number(value) <= max, {
      message: `${name} must be between ${min} and ${max}`,
    });

/** A date or date-time `Date` can parse. */
export const dateString = (name: string) =>
  z
    .string()
    .max(64, `${name} is too long`)
    .refine((value) => !Number.isNaN(Date.parse(value)), { message: `${name} must be a valid date` });

export const memoType = z.enum(['text', 'id', 'hash'], 'memo_type must be one of text, id, hash');

const urlWithProtocol = (protocols: string[], name: string, message: string) =>
  z
    .string()
    .max(2048, `${name} is too long`)
    .refine(
      (value) => {
        try {
          return protocols.includes(new URL(value).protocol);
        } catch {
          return false;
        }
      },
      { message },
    );

/** For URLs this server calls, e.g. status callbacks. */
export const httpsUrl = (name: string) =>
  urlWithProtocol(['https:'], name, `${name} must be a valid HTTPS URL`);

/** For URLs a browser is sent to; excludes `javascript:` and similar schemes. */
export const webUrl = (name: string) =>
  urlWithProtocol(['https:', 'http:'], name, `${name} must be a valid URL`);

export const languageTag = z
  .string()
  .regex(/^[A-Za-z]{2,3}(-[A-Za-z0-9]{2,8})*$/, 'lang must be a valid language tag');
