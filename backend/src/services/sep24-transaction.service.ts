import { createHash, randomUUID } from 'crypto';
import prisma from '../lib/prisma';
import logger from '../utils/logger';
import { AppError } from '../api/middleware/error.middleware';
import { assertSep24Transition, isTerminalSep24Status, normalizeSep24Status } from './sep24-state';

/**
 * How long an identical request without a nonce counts as a duplicate submission.
 * Clients that want two identical transactions within this window must send nonces.
 */
export const IMPLICIT_DUPLICATE_WINDOW_MS = 60_000;

/** Every retry means another request won a race, so a few are plenty. */
const MAX_ATTEMPTS = 5;

export type Sep24Kind = 'deposit' | 'withdrawal';

export interface CreateSep24TransactionInput {
  kind: Sep24Kind;
  account: string;
  assetCode: string;
  amount?: string;
  quoteId?: string;
  nonce?: string;
  /** Other request members that tell two requests without a nonce apart. */
  requestDetails?: Array<string | undefined>;
  requestId?: string;
}

const isUniqueViolation = (error: unknown): boolean =>
  (error as { code?: string } | null)?.code === 'P2002';

const contentionError = () =>
  new AppError(
    'The transaction is being modified by another request, please retry',
    409,
    'CONCURRENT_MODIFICATION',
  );

function buildRequestKey(input: CreateSep24TransactionInput): string {
  const { kind, account, assetCode, amount, quoteId, nonce, requestDetails = [] } = input;
  const parts = nonce
    ? ['nonce', kind, account, assetCode, nonce]
    : ['implicit', kind, account, assetCode, amount, quoteId, ...requestDetails];
  return createHash('sha256')
    .update(JSON.stringify(parts.map((part) => part ?? null)))
    .digest('hex');
}

/**
 * Creates the transaction behind an interactive flow, or returns the one an
 * equivalent request already created.
 *
 * The unique index on `sep24RequestKey` decides races, so the guarantee holds
 * across API instances and does not depend on Redis being available.
 */
export async function createSep24Transaction(
  input: CreateSep24TransactionInput,
): Promise<{ id: string; created: boolean }> {
  const { kind, account, assetCode, nonce, requestId } = input;
  const amount = input.amount ?? '0';
  const quoteId = input.quoteId ?? null;
  const sep24RequestKey = buildRequestKey(input);

  // ON CONFLICT DO NOTHING. `upsert` reads before it inserts, so parallel first
  // requests for a new account would fail on the unique public key.
  await prisma.user.createMany({ data: [{ publicKey: account }], skipDuplicates: true });
  const user = await prisma.user.findUniqueOrThrow({
    where: { publicKey: account },
    select: { id: true },
  });

  for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt++) {
    const id = randomUUID();
    try {
      await prisma.transaction.create({
        data: {
          id,
          userId: user.id,
          assetCode,
          amount,
          type: kind === 'deposit' ? 'DEPOSIT' : 'WITHDRAW',
          status: 'INCOMPLETE',
          quoteId,
          sep24RequestKey,
        },
      });
      logger.info('SEP-24 transaction created', { transactionId: id, requestId, kind, assetCode });
      return { id, created: true };
    } catch (error) {
      if (!isUniqueViolation(error)) throw error;
    }

    const existing = await prisma.transaction.findUnique({ where: { sep24RequestKey } });
    if (!existing) continue; // The key was released since the insert failed.

    const logContext = { transactionId: existing.id, requestId, kind, assetCode };
    const terminal = isTerminalSep24Status(existing.status);

    if (nonce) {
      if (existing.amount !== amount || existing.quoteId !== quoteId) {
        logger.warn('SEP-24 nonce reused with different parameters', logContext);
        throw new AppError(
          'nonce was already used for a request with different parameters',
          409,
          'NONCE_REUSED',
        );
      }
      if (terminal) {
        logger.warn('SEP-24 nonce belongs to a finished transaction', logContext);
        throw new AppError(
          'nonce belongs to a transaction that has already finished',
          409,
          'TRANSACTION_NOT_ACTIVE',
          { status: normalizeSep24Status(existing.status) },
        );
      }
    } else if (terminal || Date.now() - existing.createdAt.getTime() > IMPLICIT_DUPLICATE_WINDOW_MS) {
      // A new, unrelated request. Matching on the key lets only one caller
      // release it; everyone else then finds the replacement on the next pass.
      await prisma.transaction.updateMany({
        where: { id: existing.id, sep24RequestKey },
        data: { sep24RequestKey: `${sep24RequestKey}:${existing.id}` },
      });
      continue;
    }

    logger.info('SEP-24 duplicate request, returning existing transaction', logContext);
    return { id: existing.id, created: false };
  }

  logger.warn('SEP-24 transaction creation gave up after repeated conflicts', { requestId, kind, assetCode });
  throw contentionError();
}

export interface TransitionSep24Options {
  /** Status the caller believes is current; a mismatch is rejected with 409. */
  expectedStatus?: string;
  claimableBalanceId?: string;
  requestId?: string;
}

const transitionFields = {
  id: true,
  userId: true,
  type: true,
  status: true,
  amount: true,
  assetCode: true,
  stellarTxId: true,
  externalId: true,
  claimableBalanceId: true,
  updatedAt: true,
} as const;

/**
 * Atomically moves a transaction to `nextStatus`.
 *
 * The update only matches while the row still has the status that was validated.
 * If another writer got there first, the transition is validated again from the
 * new status, so two conflicting transitions can never both succeed.
 *
 * Repeating the current status is a no-op (`changed: false`), which makes
 * retries safe. Returns null when the transaction does not exist.
 */
export async function transitionSep24Transaction(
  id: string,
  nextStatus: string,
  { expectedStatus, claimableBalanceId, requestId }: TransitionSep24Options = {},
) {
  const next = normalizeSep24Status(nextStatus);

  for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt++) {
    const current = await prisma.transaction.findUnique({ where: { id }, select: transitionFields });
    if (!current) return null;

    const previousStatus = normalizeSep24Status(current.status);
    const changed = previousStatus !== next;
    const logContext = { transactionId: id, requestId, from: previousStatus, to: next };

    if (changed) {
      try {
        if (expectedStatus && normalizeSep24Status(expectedStatus) !== previousStatus) {
          throw new AppError(
            `Transaction is ${previousStatus}, not ${normalizeSep24Status(expectedStatus)}`,
            409,
            'STATUS_CONFLICT',
            { current_status: previousStatus, requested_status: next },
          );
        }
        assertSep24Transition(previousStatus, next);
      } catch (error) {
        logger.warn('SEP-24 status transition rejected', {
          ...logContext,
          code: (error as AppError).code,
        });
        throw error;
      }
    } else if (
      !claimableBalanceId ||
      claimableBalanceId === current.claimableBalanceId ||
      isTerminalSep24Status(previousStatus)
    ) {
      return { transaction: current, previousStatus, changed };
    }

    const [transaction] = await prisma.transaction.updateManyAndReturn({
      where: { id, status: current.status },
      data: {
        ...(changed ? { status: next.toUpperCase() } : {}),
        ...(claimableBalanceId ? { claimableBalanceId } : {}),
      },
      select: transitionFields,
    });
    if (transaction) {
      if (changed) logger.info('SEP-24 status changed', logContext);
      return { transaction, previousStatus, changed };
    }
  }

  logger.warn('SEP-24 status transition gave up after repeated conflicts', { transactionId: id, requestId, to: next });
  throw contentionError();
}
