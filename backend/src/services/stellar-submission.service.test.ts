/**
 * Runs the real coordinator, the real Redlock and real signed transactions
 * against a simulated ledger that enforces sequence numbers like the network.
 *
 * The contention suite also runs against a real Redis when REDIS_URL is set.
 */

import {
  Account,
  Asset,
  Keypair,
  Memo,
  Networks,
  Operation,
  Transaction,
  TransactionBuilder,
} from '@stellar/stellar-sdk';
import Redis from 'ioredis';
import Redlock from 'redlock';
import { metricsService } from './metrics.service';
import {
  AccountLockError,
  StellarSubmissionService,
  SubmissionOptions,
  SubmissionOutcomeUnknownError,
  SubmissionServer,
} from './stellar-submission.service';

jest.mock('../lib/redis', () => ({ redis: {}, redlock: undefined }));
jest.mock('../utils/logger', () => ({
  info: jest.fn(),
  warn: jest.fn(),
  error: jest.fn(),
  debug: jest.fn(),
}));

const FAST: Partial<SubmissionOptions> = {
  lockTtlMs: 300,
  lockWaitMs: 5_000,
  lockPollMs: 5,
  backoffBaseMs: 2,
  backoffMaxMs: 10,
};

const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/** Single-node stand-in for the three Redlock scripts, with real expiry. */
class InMemoryRedis {
  private entries = new Map<string, { value: string; expiresAt: number }>();
  down = false;
  failExtend = false;

  async evalsha(hash: string, _keys: number, [key, value, ttl]: [string, string, number?]) {
    if (this.down) throw new Error('Connection is closed.');
    const entry = this.entries.get(key);
    const live = entry && entry.expiresAt > Date.now() ? entry : undefined;
    const kind = this.scriptKind(hash);
    if (kind === 'acquire') {
      if (live) return 0;
      this.entries.set(key, { value, expiresAt: Date.now() + ttl! });
      return 1;
    }
    if (live?.value !== value) return 0;
    if (kind === 'release') this.entries.delete(key);
    else if (this.failExtend) throw new Error('READONLY');
    else live.expiresAt = Date.now() + ttl!;
    return 1;
  }

  private scriptKind(hash: string): 'acquire' | 'extend' | 'release' {
    const scripts = (new Redlock([this as never]) as any).scripts;
    if (scripts.acquireScript.hash === hash) return 'acquire';
    return scripts.extendScript.hash === hash ? 'extend' : 'release';
  }
}

const horizonError = (status: number, transaction?: string) =>
  Object.assign(new Error(`HTTP ${status}`), {
    response: { status, data: transaction ? { extras: { result_codes: { transaction } } } : {} },
  });

/** Accepts a transaction only if it carries exactly the next sequence number. */
class Ledger {
  sequences = new Map<string, bigint>();
  applied = new Map<string, Transaction>();
  submissions: string[] = [];
  maxInFlight = 0;
  latencyMs = 5;
  /** Called before each submission is processed; may throw. */
  before: (submission: number) => void = () => undefined;
  /** Called after each submission is processed; may throw to lose the reply. */
  after: (submission: number) => void = () => undefined;
  private inFlight = new Map<string, number>();

  readonly server: SubmissionServer = {
    loadAccount: async (id) => {
      await wait(1);
      return new Account(id, String(this.sequences.get(id) ?? 0n)) as never;
    },
    getTransaction: async (hash) => {
      if (!this.applied.has(hash)) throw horizonError(404);
      return { hash, ledger_attr: 7, successful: true } as never;
    },
    submitTransaction: async (envelope) => {
      const tx = envelope as Transaction;
      const hash = tx.hash().toString('hex');
      const n = this.submissions.push(hash);
      const inFlight = (this.inFlight.get(tx.source) ?? 0) + 1;
      this.inFlight.set(tx.source, inFlight);
      this.maxInFlight = Math.max(this.maxInFlight, inFlight);
      try {
        await wait(this.latencyMs);
        this.before(n);
        if (BigInt(tx.sequence) !== (this.sequences.get(tx.source) ?? 0n) + 1n) {
          throw horizonError(400, 'tx_bad_seq');
        }
        this.sequences.set(tx.source, BigInt(tx.sequence));
        this.applied.set(hash, tx);
        this.after(n);
        return { hash, ledger: 7 } as never;
      } finally {
        this.inFlight.set(tx.source, this.inFlight.get(tx.source)! - 1);
      }
    },
  };
}

const signer = (keypair: Keypair, memo = '') => (account: Account) => {
  const tx = new TransactionBuilder(account, { fee: '100', networkPassphrase: Networks.TESTNET })
    .addOperation(
      Operation.payment({ destination: keypair.publicKey(), asset: Asset.native(), amount: '1' })
    )
    .addMemo(Memo.text(memo))
    .setTimeout(30)
    .build();
  tx.sign(keypair);
  return tx;
};

const metric = async (name: string, labels: Record<string, string>): Promise<number> => {
  const found = (await (metricsService as any).registry.getSingleMetric(name).get()).values.find(
    (v: any) => Object.entries(labels).every(([key, value]) => v.labels[key] === value)
  );
  return found?.value ?? 0;
};

describe.each([
  ['in-memory lock', () => new InMemoryRedis() as unknown as Redis, true],
  ['real Redis', () => new Redis(process.env.REDIS_URL as string), Boolean(process.env.REDIS_URL)],
])('concurrent workers (%s)', (_name, connect, enabled) => {
  const run = enabled ? it : it.skip;
  let connections: Redis[] = [];

  /** Independent workers: own service, own Redlock, shared Redis. */
  const createWorkers = (count: number, options: Partial<SubmissionOptions> = {}) => {
    const first = connect();
    connections = [first];
    return Array.from({ length: count }, (_, i) => {
      const client = i > 0 && first instanceof Redis ? connect() : first;
      if (client !== first) connections.push(client);
      return new StellarSubmissionService({ ...FAST, ...options }, new Redlock([client]));
    });
  };

  afterEach(async () => {
    await Promise.all(connections.map((c) => (c instanceof Redis ? c.quit() : undefined)));
  });

  run('serializes submissions for the same account without any conflict', async () => {
    const ledger = new Ledger();
    const keypair = Keypair.random();
    const workers = createWorkers(12);

    const results = await Promise.all(
      workers.map((worker, i) =>
        worker.submitBuilt({
          accountId: keypair.publicKey(),
          server: ledger.server,
          flow: 'payment',
          build: signer(keypair, `payment ${i}`),
        })
      )
    );

    expect(ledger.maxInFlight).toBe(1);
    // One send each: nobody ever hit tx_bad_seq.
    expect(ledger.submissions).toHaveLength(12);
    expect(new Set(results.map((r) => r.transaction.sequence)).size).toBe(12);
    expect(ledger.sequences.get(keypair.publicKey())).toBe(12n);
  });

  run('does not serialize different accounts', async () => {
    const ledger = new Ledger();
    ledger.latencyMs = 100;
    const [a, b] = createWorkers(2);
    let running = 0;
    let peak = 0;
    const server: SubmissionServer = {
      ...ledger.server,
      submitTransaction: async (tx, attempt) => {
        peak = Math.max(peak, ++running);
        return ledger.server.submitTransaction(tx, attempt).finally(() => running--);
      },
    };

    await Promise.all(
      [a, b].map((worker) => {
        const keypair = Keypair.random();
        return worker.submitBuilt({
          accountId: keypair.publicKey(),
          server,
          flow: 'payment',
          build: signer(keypair),
        });
      })
    );

    expect(peak).toBe(2);
  });

  run('keeps the lock while a submission outlives the lock TTL', async () => {
    const ledger = new Ledger();
    ledger.latencyMs = 800; // > 2x lockTtlMs
    const keypair = Keypair.random();

    await Promise.all(
      createWorkers(2).map((worker, i) =>
        worker.submitBuilt({
          accountId: keypair.publicKey(),
          server: ledger.server,
          flow: 'payment',
          build: signer(keypair, String(i)),
        })
      )
    );

    expect(ledger.maxInFlight).toBe(1);
    expect(ledger.submissions).toHaveLength(2);
  });

  run('gives up without submitting when the lock wait times out', async () => {
    const ledger = new Ledger();
    ledger.latencyMs = 500;
    const keypair = Keypair.random();
    const [holder, waiter] = createWorkers(2, { lockWaitMs: 50 });
    const submit = (worker: StellarSubmissionService, memo: string) =>
      worker.submitBuilt({
        accountId: keypair.publicKey(),
        server: ledger.server,
        flow: 'payment',
        build: signer(keypair, memo),
      });

    const first = submit(holder, 'first');
    await wait(100);
    await expect(submit(waiter, 'second')).rejects.toMatchObject({
      name: 'AccountLockError',
      reason: 'timeout',
    });
    await first;
    expect(ledger.submissions).toHaveLength(1);

    // The lock is released afterwards, so the account is usable again.
    await submit(waiter, 'second');
    expect(ledger.applied.size).toBe(2);
  });
});

describe('StellarSubmissionService', () => {
  let ledger: Ledger;
  let redis: InMemoryRedis;
  let service: StellarSubmissionService;
  let keypair: Keypair;

  const createService = (options: Partial<SubmissionOptions> = {}) =>
    new StellarSubmissionService({ ...FAST, ...options }, new Redlock([redis as never]));
  const submitBuilt = () =>
    service.submitBuilt({
      accountId: keypair.publicKey(),
      server: ledger.server,
      flow: 'payment',
      build: signer(keypair),
    });
  const submitSigned = (transaction: Transaction) =>
    service.submitSigned({ transaction, server: ledger.server, flow: 'client' });
  const signedWithSequence = (sequence: number) =>
    signer(keypair)(new Account(keypair.publicKey(), String(sequence - 1)));

  beforeEach(() => {
    (metricsService as any).registry.resetMetrics();
    ledger = new Ledger();
    redis = new InMemoryRedis();
    service = createService();
    keypair = Keypair.random();
  });

  describe('lock failures', () => {
    it('fails closed when Redis is unavailable', async () => {
      redis.down = true;
      await expect(submitBuilt()).rejects.toMatchObject({ reason: 'unavailable' });
      expect(ledger.submissions).toHaveLength(0);
      expect(await metric('stellar_account_lock_total', { outcome: 'unavailable' })).toBe(1);
    });

    it('does not send an envelope once the lock has been lost', async () => {
      redis.failExtend = true;
      service = createService({ maxSequenceAttempts: 1, lockTtlMs: 30 });
      const slow = { ...ledger.server };
      slow.loadAccount = async (id) => {
        await wait(60);
        return ledger.server.loadAccount(id);
      };

      await expect(
        service.submitBuilt({
          accountId: keypair.publicKey(),
          server: slow,
          flow: 'payment',
          build: signer(keypair),
        })
      ).rejects.toBeInstanceOf(AccountLockError);
      expect(ledger.submissions).toHaveLength(0);
    });
  });

  describe('sequence conflicts', () => {
    it('reloads the sequence, rebuilds and records metrics', async () => {
      // Something outside this backend uses the account after we loaded it.
      ledger.before = (n) => {
        if (n === 1) ledger.sequences.set(keypair.publicKey(), 41n);
      };

      const { transaction } = await submitBuilt();

      expect(transaction.sequence).toBe('42');
      expect(ledger.submissions).toHaveLength(2);
      expect(await metric('stellar_sequence_conflicts_total', { flow: 'payment' })).toBe(1);
      expect(
        await metric('stellar_submission_retries_total', { reason: 'sequence_conflict' })
      ).toBe(1);
    });

    it('stops after the configured attempts, backing off exponentially', async () => {
      const sleeps: number[] = [];
      const realSetTimeout = global.setTimeout;
      const spy = jest.spyOn(global, 'setTimeout').mockImplementation(((fn: () => void, ms: number) => {
        if (ms >= 1000) sleeps.push(ms);
        return realSetTimeout(fn, ms >= 1000 ? 0 : ms);
      }) as never);
      service = createService({ maxSequenceAttempts: 4, backoffBaseMs: 2_000, backoffMaxMs: 6_000 });
      ledger.before = () => {
        throw horizonError(400, 'tx_bad_seq');
      };

      try {
        await expect(submitBuilt()).rejects.toThrow('HTTP 400');
      } finally {
        spy.mockRestore();
      }

      expect(ledger.submissions).toHaveLength(4);
      expect(sleeps).toHaveLength(3);
      [2_000, 4_000, 6_000].forEach((ceiling, i) => {
        expect(sleeps[i]).toBeGreaterThanOrEqual(ceiling / 2);
        expect(sleeps[i]).toBeLessThanOrEqual(ceiling);
      });
    });

    it('waits for a signed transaction whose predecessor has not landed yet', async () => {
      const second = submitSigned(signedWithSequence(2));
      await submitSigned(signedWithSequence(1));
      await second;
      expect(ledger.applied.size).toBe(2);
    });

    it('rejects a stale signed transaction without resending it', async () => {
      ledger.sequences.set(keypair.publicKey(), 5n);
      await expect(submitSigned(signedWithSequence(3))).rejects.toThrow('HTTP 400');
      expect(ledger.submissions).toHaveLength(1);
      expect(await metric('stellar_sequence_conflicts_total', { flow: 'client' })).toBe(1);
    });

    it('reports success when the same signed transaction was already applied', async () => {
      const tx = signedWithSequence(1);
      await submitSigned(tx);
      await expect(submitSigned(tx)).resolves.toMatchObject({ hash: tx.hash().toString('hex') });
      expect(ledger.applied.size).toBe(1);
    });
  });

  describe('ambiguous outcomes never pay twice', () => {
    it('finds a transaction that was applied although the reply was lost', async () => {
      ledger.after = () => {
        throw horizonError(504);
      };
      const { response, transaction } = await submitBuilt();
      expect(response.hash).toBe(transaction.hash().toString('hex'));
      expect(ledger.submissions).toHaveLength(1);
    });

    it('resends the identical envelope when the first send did not arrive', async () => {
      ledger.before = (n) => {
        if (n === 1) throw Object.assign(new Error('socket hang up'), { code: 'ECONNRESET' });
      };
      await submitBuilt();
      expect(ledger.submissions).toHaveLength(2);
      expect(new Set(ledger.submissions).size).toBe(1);
    });

    it('does not rebuild on tx_bad_seq that follows an ambiguous send', async () => {
      // Applied, reply lost, and the lookup lags: resends then see tx_bad_seq
      // caused by our own transaction. Rebuilding here would pay twice.
      ledger.after = () => {
        throw horizonError(504);
      };
      ledger.server.getTransaction = async () => {
        throw horizonError(404);
      };

      const error = await submitBuilt().catch((e) => e);

      expect(error).toBeInstanceOf(SubmissionOutcomeUnknownError);
      expect(error.transactionHash).toBe(ledger.submissions[0]);
      expect(new Set(ledger.submissions).size).toBe(1);
      expect(ledger.applied.size).toBe(1);
      expect(await metric('stellar_submission_unknown_total', { flow: 'payment' })).toBe(1);
    });

    it('surfaces a transaction that was included in a ledger but failed', async () => {
      ledger.before = () => {
        throw horizonError(504);
      };
      ledger.server.getTransaction = async (hash) =>
        ({ hash, ledger_attr: 7, successful: false }) as never;
      await expect(submitBuilt()).rejects.toThrow('was included in ledger 7 but failed');
      expect(ledger.submissions).toHaveLength(1);
    });
  });

  it('does not retry other definitive rejections', async () => {
    ledger.before = () => {
      throw horizonError(400, 'tx_insufficient_balance');
    };
    await expect(submitBuilt()).rejects.toThrow('HTTP 400');
    expect(ledger.submissions).toHaveLength(1);
  });

  it('retries transient failures to load the account', async () => {
    const load = ledger.server.loadAccount;
    ledger.server.loadAccount = jest.fn(load).mockRejectedValueOnce(horizonError(503));
    await submitBuilt();
    expect(ledger.applied.size).toBe(1);
  });
});
