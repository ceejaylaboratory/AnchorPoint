/**
 * Stellar submission coordinator
 *
 * Every transaction the backend sends to Horizon goes through here so that
 * submissions which consume the same account's sequence number are serialized
 * across workers and processes.
 *
 * Safety rules:
 *  - The sequence number is read, used and submitted under one per-account
 *    Redis lock, which is extended for as long as the submission takes.
 *  - A transaction is only rebuilt (new sequence, new hash) after the network
 *    definitively rejected the previous one with a bad sequence.
 *  - When the outcome is ambiguous (timeout, 5xx, dropped connection) only the
 *    identical signed envelope is resent. The network applies a given hash at
 *    most once, so this cannot pay twice. If the outcome still cannot be
 *    established, SubmissionOutcomeUnknownError is thrown; callers must not
 *    re-sign the same intent in response.
 */

import {
  FeeBumpTransaction,
  Horizon,
  Transaction,
  extractBaseAddress,
} from '@stellar/stellar-sdk';
import { redlock as defaultRedlock } from '../lib/redis';
import logger from '../utils/logger';
import { metricsService } from './metrics.service';

type SignedTransaction = Transaction | FeeBumpTransaction;
export type SubmitResponse = Horizon.HorizonApi.SubmitTransactionResponse;

/** Low-cardinality label identifying the calling code path in metrics. */
export type SubmissionFlow =
  | 'payment'
  | 'batch'
  | 'client'
  | 'relayer'
  | 'fee_bump'
  | 'multisig'
  | 'contract_queue';

/** The Horizon operations the coordinator needs. */
export interface SubmissionServer {
  loadAccount(accountId: string): Promise<Horizon.AccountResponse>;
  /**
   * Must perform a single attempt: a hidden internal retry could turn an
   * ambiguous failure into what looks like a definitive rejection.
   */
  submitTransaction(tx: SignedTransaction, attempt: number): Promise<SubmitResponse>;
  getTransaction(hash: string): Promise<Horizon.ServerApi.TransactionRecord>;
}

export function toSubmissionServer(server: Horizon.Server): SubmissionServer {
  return {
    loadAccount: (accountId) => server.loadAccount(accountId),
    submitTransaction: (tx) => server.submitTransaction(tx),
    getTransaction: (hash) => server.transactions().transaction(hash).call(),
  };
}

/** The per-account lock was not held, so nothing was sent to the network. */
export class AccountLockError extends Error {
  constructor(
    public readonly reason: 'timeout' | 'unavailable' | 'lost',
    accountId: string
  ) {
    super(`Could not hold submission lock for account ${accountId} (${reason}); nothing was submitted`);
    this.name = 'AccountLockError';
  }
}

/** The envelope may or may not have been applied. Do not re-sign the intent. */
export class SubmissionOutcomeUnknownError extends Error {
  constructor(
    public readonly transactionHash: string,
    public readonly cause: unknown
  ) {
    super(
      `Outcome of transaction ${transactionHash} is unknown; check it on the network before paying again`
    );
    this.name = 'SubmissionOutcomeUnknownError';
  }
}

type HorizonResultCodes = {
  transaction?: string;
  inner_transaction?: string;
  operations?: string[];
};

// The SDK surfaces either the axios error (`response.data.extras`) or a
// BadResponseError whose `response` is already the problem document.
function resultCodes(error: any): HorizonResultCodes | undefined {
  return error?.response?.data?.extras?.result_codes ?? error?.response?.extras?.result_codes;
}

function httpStatus(error: any): number | undefined {
  const status = error?.response?.status ?? error?.response?.data?.status;
  return typeof status === 'number' ? status : undefined;
}

function hasTransactionCode(error: unknown, code: string): boolean {
  const codes = resultCodes(error);
  return codes?.transaction === code || codes?.inner_transaction === code;
}

export function isSequenceConflict(error: unknown): boolean {
  return hasTransactionCode(error, 'tx_bad_seq');
}

const NEVER_CONNECTED_CODES = new Set(['ECONNREFUSED', 'ENOTFOUND', 'EAI_AGAIN']);

/**
 * - `rejected`: the network refused it, or the SDK refused to send it
 * - `not_sent`: it never reached the network, resending is safe
 * - `ambiguous`: it may have been accepted
 */
function classifySubmitError(error: any): 'rejected' | 'not_sent' | 'ambiguous' {
  if (resultCodes(error) || error?.name === 'AccountRequiresMemoError') return 'rejected';
  const status = httpStatus(error);
  if (status === 429) return 'not_sent';
  if (status !== undefined && status >= 400 && status < 500 && status !== 408) return 'rejected';
  if (status === undefined && NEVER_CONNECTED_CODES.has(error?.code)) return 'not_sent';
  return 'ambiguous';
}

function isTransientReadError(error: unknown): boolean {
  const status = httpStatus(error);
  return status === undefined || status === 408 || status === 429 || status >= 500;
}

function isNotFound(error: any): boolean {
  return httpStatus(error) === 404 || error?.name === 'NotFoundError';
}

export interface SubmissionOptions {
  /** Lock lifetime; extended automatically while a submission is running. */
  lockTtlMs: number;
  /** How long to queue behind other submissions before giving up. */
  lockWaitMs: number;
  lockPollMs: number;
  /** Total attempts when the network reports a sequence conflict. */
  maxSequenceAttempts: number;
  /** Total sends of one signed envelope when a send fails or is ambiguous. */
  maxEnvelopeSends: number;
  backoffBaseMs: number;
  backoffMaxMs: number;
}

const DEFAULT_OPTIONS: SubmissionOptions = {
  lockTtlMs: 15_000,
  lockWaitMs: 60_000,
  lockPollMs: 200,
  maxSequenceAttempts: 5,
  maxEnvelopeSends: 4,
  backoffBaseMs: 500,
  backoffMaxMs: 8_000,
};

type RedlockClient = Pick<typeof defaultRedlock, 'acquire' | 'extend' | 'release'>;

interface HeldLock {
  assertHeld(): void;
}

export class StellarSubmissionService {
  private readonly options: SubmissionOptions;

  constructor(
    options: Partial<SubmissionOptions> = {},
    private readonly lockClient?: RedlockClient
  ) {
    this.options = { ...DEFAULT_OPTIONS, ...options };
  }

  /**
   * Build, sign and submit a transaction for an account we hold keys for.
   *
   * `build` receives a freshly loaded account and must return a signed
   * transaction using it as source. It is called again, with a newly loaded
   * account, only after a definitive sequence conflict.
   */
  async submitBuilt<T extends SignedTransaction>(params: {
    accountId: string;
    server: SubmissionServer;
    flow: SubmissionFlow;
    build: (account: Horizon.AccountResponse) => T;
  }): Promise<{ response: SubmitResponse; transaction: T }> {
    const { accountId, server, flow, build } = params;

    return this.withRetries(accountId, flow, () =>
      this.withAccountLock(accountId, async (lock) => {
        let account: Horizon.AccountResponse;
        try {
          account = await server.loadAccount(accountId);
        } catch (error) {
          throw isTransientReadError(error) ? new RetryableError('load_account', error) : error;
        }
        const transaction = build(account);
        try {
          return { response: await this.sendEnvelope(transaction, server, flow, lock), transaction };
        } catch (error) {
          throw isSequenceConflict(error) ? new RetryableError('sequence_conflict', error) : error;
        }
      })
    );
  }

  /**
   * Submit a transaction signed elsewhere. It can never be rebuilt, so on a
   * sequence conflict the account is refreshed and the same envelope is
   * retried only while its sequence number can still become valid.
   */
  async submitSigned(params: {
    transaction: SignedTransaction;
    server: SubmissionServer;
    flow: SubmissionFlow;
  }): Promise<SubmitResponse> {
    const { transaction, server, flow } = params;
    const inner = innerTransaction(transaction);
    const accountId = baseAccountId(inner.source);

    // The lock is dropped between attempts so that a queued transaction with
    // the preceding sequence number gets a chance to go first.
    return this.withRetries(accountId, flow, () =>
      this.withAccountLock(accountId, async (lock) => {
        try {
          return await this.sendEnvelope(transaction, server, flow, lock);
        } catch (error) {
          if (!isSequenceConflict(error)) throw error;

          // Refresh before looking up the hash: if this envelope is what
          // advanced the account, the lookup is then guaranteed to see it.
          let current: string | undefined;
          try {
            current = (await server.loadAccount(accountId)).sequenceNumber();
          } catch (refreshError) {
            logger.warn('Could not refresh sequence after conflict', {
              accountId,
              error: errorMessage(refreshError),
            });
          }

          const applied = await this.findApplied(transaction, server, flow);
          if (applied) return applied;

          if (current !== undefined && BigInt(inner.sequence) <= BigInt(current)) {
            metricsService.incrementStellarSequenceConflict(flow);
            logger.warn('Signed transaction has a stale sequence number', {
              accountId,
              flow,
              transactionSequence: inner.sequence,
              accountSequence: current,
            });
            throw error;
          }
          throw new RetryableError('sequence_conflict', error);
        }
      })
    );
  }

  /** Runs `attempt` again, with backoff and outside the lock, when it is safe to. */
  private async withRetries<T>(
    accountId: string,
    flow: SubmissionFlow,
    attempt: () => Promise<T>
  ): Promise<T> {
    for (let n = 1; ; n++) {
      try {
        return await attempt();
      } catch (error) {
        let reason: string;
        let original: unknown = error;
        if (error instanceof RetryableError) {
          reason = error.reason;
          original = error.original;
        } else if (error instanceof AccountLockError && error.reason === 'lost') {
          reason = 'lock_lost';
        } else {
          throw error;
        }

        if (reason === 'sequence_conflict') metricsService.incrementStellarSequenceConflict(flow);

        const exhausted = n >= this.options.maxSequenceAttempts;
        const delayMs = this.backoff(n);
        logger.warn(
          exhausted ? 'Stellar submission retries exhausted' : 'Retrying Stellar submission',
          {
            accountId,
            flow,
            reason,
            attempt: n,
            maxAttempts: this.options.maxSequenceAttempts,
            ...(exhausted ? {} : { delayMs }),
            error: errorMessage(original),
          }
        );
        if (exhausted) throw original;
        metricsService.incrementStellarSubmissionRetry(flow, reason);
        await sleep(delayMs);
      }
    }
  }

  /** Sends one signed envelope until its outcome is known, never altering it. */
  private async sendEnvelope(
    tx: SignedTransaction,
    server: SubmissionServer,
    flow: SubmissionFlow,
    lock: HeldLock
  ): Promise<SubmitResponse> {
    let maybeAccepted = false;
    let lastError: unknown;

    for (let send = 0; send < this.options.maxEnvelopeSends; send++) {
      if (send > 0) {
        const reason = maybeAccepted ? 'ambiguous_outcome' : 'not_sent';
        metricsService.incrementStellarSubmissionRetry(flow, reason);
        logger.warn('Resending identical signed envelope', {
          flow,
          reason,
          send: send + 1,
          error: errorMessage(lastError),
        });
        await sleep(this.backoff(send));
      }

      if (maybeAccepted) {
        const applied = await this.findApplied(tx, server, flow);
        if (applied) return applied;
      } else {
        // Losing the lock only matters while the envelope is certainly unsent.
        lock.assertHeld();
      }

      try {
        return await server.submitTransaction(tx, send);
      } catch (error) {
        lastError = error;
        const kind = classifySubmitError(error);
        // `tx_failed` means it is in the ledger, so it is final regardless.
        if (kind === 'rejected' && (!maybeAccepted || hasTransactionCode(error, 'tx_failed'))) {
          throw error;
        }
        // Once an earlier send may have been accepted, a rejection (typically
        // tx_bad_seq) can be caused by that very send: keep looking it up.
        if (kind === 'ambiguous') maybeAccepted = true;
      }
    }

    if (!maybeAccepted) throw lastError;

    const applied = await this.findApplied(tx, server, flow);
    if (applied) return applied;

    const hash = transactionHash(tx);
    metricsService.incrementStellarSubmissionUnknown(flow);
    logger.error('Stellar transaction outcome unknown; manual reconciliation required', {
      flow,
      hash,
      error: errorMessage(lastError),
    });
    throw new SubmissionOutcomeUnknownError(hash, lastError);
  }

  /**
   * Returns the ledger result if the envelope was applied, undefined if that
   * cannot be confirmed. Throws if it was included in a ledger but failed.
   */
  private async findApplied(
    tx: SignedTransaction,
    server: SubmissionServer,
    flow: SubmissionFlow
  ): Promise<SubmitResponse | undefined> {
    const hash = transactionHash(tx);
    let record: Horizon.ServerApi.TransactionRecord;
    try {
      record = await server.getTransaction(hash);
    } catch (error) {
      if (!isNotFound(error)) {
        logger.warn('Could not look up transaction', { hash, flow, error: errorMessage(error) });
      }
      return undefined;
    }

    if (!record.successful) {
      throw Object.assign(
        new Error(`Transaction ${hash} was included in ledger ${record.ledger_attr} but failed`),
        { response: { status: 400, data: { status: 400, extras: { result_xdr: record.result_xdr } } } }
      );
    }

    logger.info('Transaction had already been applied', { hash, flow, ledger: record.ledger_attr });
    return {
      hash: record.hash,
      ledger: record.ledger_attr,
      successful: true,
      envelope_xdr: record.envelope_xdr,
      result_xdr: record.result_xdr,
      result_meta_xdr: record.result_meta_xdr,
      paging_token: record.paging_token,
      fee_charged: record.fee_charged,
    } as SubmitResponse;
  }

  /** Runs `task` while holding the account's lock, or fails without running it. */
  private async withAccountLock<T>(
    accountId: string,
    task: (lock: HeldLock) => Promise<T>
  ): Promise<T> {
    const client = this.lockClient ?? defaultRedlock;
    const { lockTtlMs } = this.options;

    let { lock, expiresAt } = await this.acquireLock(client, accountId);

    let extension: Promise<void> | null = null;
    const timer = setInterval(() => {
      if (extension) return;
      const startedAt = Date.now();
      extension = client
        .extend(lock, lockTtlMs, { retryCount: 0 })
        .then((extended) => {
          lock = extended;
          expiresAt = startedAt + lockTtlMs;
        })
        .catch((error) => {
          // Retried on the next tick; assertHeld() reports it once expired.
          logger.warn('Failed to extend submission lock', { accountId, error: errorMessage(error) });
        })
        .finally(() => {
          extension = null;
        });
    }, Math.floor(lockTtlMs / 3));
    timer.unref();

    try {
      return await task({
        assertHeld: () => {
          if (Date.now() >= expiresAt) {
            metricsService.observeStellarAccountLock('lost');
            throw new AccountLockError('lost', accountId);
          }
        },
      });
    } finally {
      clearInterval(timer);
      if (extension) await extension;
      // A failed release must not mask the result of a completed submission.
      await client.release(lock).catch((error) => {
        logger.warn('Failed to release submission lock; it will expire', {
          accountId,
          error: errorMessage(error),
        });
      });
    }
  }

  private async acquireLock(client: RedlockClient, accountId: string) {
    const { lockTtlMs, lockWaitMs, lockPollMs } = this.options;
    const key = `stellar:submit:lock:${accountId}`;
    const startedAt = Date.now();

    for (;;) {
      const attemptedAt = Date.now();
      try {
        const lock = await client.acquire([key], lockTtlMs, { retryCount: 0 });
        metricsService.observeStellarAccountLock('acquired', (Date.now() - startedAt) / 1000);
        return { lock, expiresAt: attemptedAt + lockTtlMs };
      } catch (error) {
        const contended = await isContention(error);
        const waitedMs = Date.now() - startedAt;
        if (contended && waitedMs < lockWaitMs) {
          await sleep(lockPollMs * (0.5 + Math.random()));
          continue;
        }
        // Fail closed: without the lock we cannot submit safely.
        const reason = contended ? 'timeout' : 'unavailable';
        metricsService.observeStellarAccountLock(reason, waitedMs / 1000);
        logger.warn('Could not acquire submission lock', {
          accountId,
          reason,
          waitedMs,
          error: errorMessage(error),
        });
        throw new AccountLockError(reason, accountId);
      }
    }
  }

  /** Exponential backoff with jitter over the upper half of the interval. */
  private backoff(attempt: number): number {
    const ceiling = Math.min(
      this.options.backoffBaseMs * 2 ** (attempt - 1),
      this.options.backoffMaxMs
    );
    return Math.round(ceiling * (0.5 + Math.random() / 2));
  }
}

class RetryableError extends Error {
  constructor(
    readonly reason: 'sequence_conflict' | 'load_account',
    readonly original: unknown
  ) {
    super(reason);
  }
}

/** Redlock reports held locks and Redis failures alike; tell them apart. */
async function isContention(error: any): Promise<boolean> {
  if (!Array.isArray(error?.attempts) || error.attempts.length === 0) return false;
  const stats = await error.attempts[error.attempts.length - 1];
  const votes: Error[] = [...stats.votesAgainst.values()];
  return votes.some((vote) => vote.name === 'ResourceLockedError');
}

function innerTransaction(tx: SignedTransaction): Transaction {
  return 'innerTransaction' in tx ? tx.innerTransaction : tx;
}

/** Horizon resolves the inner hash whether or not the inner tx was fee-bumped. */
function transactionHash(tx: SignedTransaction): string {
  return innerTransaction(tx).hash().toString('hex');
}

/** Muxed (M...) sources share the sequence number of the underlying account. */
function baseAccountId(source: string): string {
  return source.startsWith('M') ? extractBaseAddress(source) : source;
}

function errorMessage(error: unknown): string {
  const codes = resultCodes(error);
  if (codes) return JSON.stringify(codes);
  return error instanceof Error ? error.message : String(error);
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export const stellarSubmissionService = new StellarSubmissionService();
