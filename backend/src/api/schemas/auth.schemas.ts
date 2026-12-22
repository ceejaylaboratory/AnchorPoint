import { z } from 'zod';
import { optionalString, stellarPublicKey, transactionXdr } from './common.schemas';

/** SEP-10 authentication schemas. */

const threshold = z.enum(['low', 'medium', 'high'], 'threshold must be one of low, medium, high');
const signerWeight = z.number().int().min(0).max(255);

const signerSchema = z.object({
  publicKey: stellarPublicKey('publicKey'),
  weight: signerWeight,
  signed: z.boolean().optional(),
});

const signatureSchema = z.object({
  publicKey: stellarPublicKey('publicKey'),
  signature: z.string().min(1, 'signature is required').max(512),
  weight: signerWeight,
});

/** Stellar accounts hold at most 20 signers plus the master key. */
const MAX_SIGNERS = 21;

// `client_domain` is only bounded here: the controller answers a malformed one
// with the `invalid_client_domain` error SEP-10 clients look for.
const challengeFields = {
  client_domain: optionalString('client_domain', 253),
  home_domain: optionalString('home_domain', 253),
  memo: optionalString('memo', 20),
};

export const challengeQuerySchema = z.object({
  account: stellarPublicKey('account').optional(),
  ...challengeFields,
});

/**
 * `POST /auth` serves both steps of SEP-10: `{ account }` requests a challenge
 * and `{ transaction }` exchanges the signed one for a token.
 */
export const authBodySchema = z.strictObject({
  account: stellarPublicKey('account').optional(),
  ...challengeFields,
  signers: z.array(signerSchema).max(MAX_SIGNERS).optional(),
  threshold: threshold.optional(),
  multiKey: z.boolean().optional(),
  transaction: transactionXdr('transaction').optional(),
  signatures: z.array(signatureSchema).max(MAX_SIGNERS).optional(),
});

export const tokenBodySchema = z.strictObject({
  transaction: z
    .string({ error: 'transaction parameter is required' })
    .min(1, 'transaction parameter is required')
    .max(100_000, 'transaction is too large'),
  signatures: z.array(signatureSchema).max(MAX_SIGNERS).optional(),
  threshold: threshold.optional(),
});

/** The refresh token may arrive in the body or as a Bearer header, so both are optional. */
export const refreshBodySchema = z.strictObject({
  refresh_token: optionalString('refresh_token', 4096),
  refreshToken: optionalString('refreshToken', 4096),
});
