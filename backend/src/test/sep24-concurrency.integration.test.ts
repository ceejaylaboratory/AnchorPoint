/**
 * Concurrent SEP-24 requests against a real PostgreSQL database: the guarantees
 * come from its unique index and row-level atomicity, so a mock proves nothing.
 *
 * Needs DATABASE_URL to point at a migrated PostgreSQL database, as in CI.
 */
import express from 'express';
import request from 'supertest';
import { Keypair } from '@stellar/stellar-sdk';

jest.mock('../lib/redis', () => {
  const values = new Map<string, string>();
  return {
    __esModule: true,
    redis: {
      get: async (key: string) => values.get(key) ?? null,
      set: async (key: string, value: string) => void values.set(key, value),
      del: async (key: string) => Number(values.delete(key)),
      expire: async () => 1,
      publish: jest.fn(async () => 1),
      duplicate: () => ({ subscribe: () => undefined, on: () => undefined }),
    },
    redlock: {},
  };
});

import prisma from '../lib/prisma';
import { redis } from '../lib/redis';
import logger from '../utils/logger';
import sep24Router from '../api/routes/sep24.route';
import { requestContextMiddleware } from '../api/middleware/request-context.middleware';
import { tracingMiddleware } from '../api/middleware/tracing.middleware';
import { errorHandler } from '../api/middleware/error-handler.middleware';
import { Sep24Service } from '../services/sep24.service';
import { IMPLICIT_DUPLICATE_WINDOW_MS } from '../services/sep24-transaction.service';

const hasPostgres = /^postgres(ql)?:\/\//.test(process.env.DATABASE_URL ?? '');
const PARALLEL = 20;
const CALLBACK = 'https://partner.example/hook';

(hasPostgres ? describe : describe.skip)('SEP-24 concurrency', () => {
  const app = express();
  app.use(requestContextMiddleware, tracingMiddleware, express.json());
  app.use('/sep24', sep24Router);
  app.use(errorHandler);

  const accounts: string[] = [];
  const newAccount = () => {
    const account = Keypair.random().publicKey();
    accounts.push(account);
    return account;
  };

  const start = (body: object, kind: 'deposit' | 'withdraw' = 'deposit') =>
    request(app)
      .post(`/sep24/transactions/${kind}/interactive`)
      .send({ asset_code: 'USDC', amount: '25', ...body });
  const patch = (id: string, body: object) =>
    request(app).patch(`/sep24/transactions/${id}/status`).send(body);
  const inParallel = <T>(run: (i: number) => PromiseLike<T>, n = PARALLEL) =>
    Promise.all(Array.from({ length: n }, (_, i) => run(i)));
  const rows = (account: string) =>
    prisma.transaction.findMany({ where: { user: { publicKey: account } } });

  let notify: jest.SpyInstance;
  beforeEach(() => {
    (redis.publish as jest.Mock).mockClear();
    notify = jest
      .spyOn(Sep24Service, 'notifyStatusChange')
      .mockResolvedValue({ delivered: true, attempts: 1, idempotencyKey: 'k' });
  });
  afterEach(() => jest.restoreAllMocks());

  afterAll(async () => {
    await prisma.transaction.deleteMany({ where: { user: { publicKey: { in: accounts } } } });
    await prisma.user.deleteMany({ where: { publicKey: { in: accounts } } });
    await prisma.$disconnect();
  });

  describe('creation', () => {
    it.each(['deposit', 'withdraw'] as const)(
      'creates one %s for parallel requests with the same nonce',
      async (kind) => {
        const account = newAccount();
        const responses = await inParallel(() => start({ account, nonce: 'n-1' }, kind));

        expect(responses.map((res) => res.status)).toEqual(Array(PARALLEL).fill(200));
        const ids = new Set(responses.map((res) => res.body.id));
        expect(ids.size).toBe(1);

        const stored = await rows(account);
        expect(stored).toHaveLength(1);
        expect(stored[0]).toMatchObject({
          id: [...ids][0],
          status: 'INCOMPLETE',
          type: kind === 'deposit' ? 'DEPOSIT' : 'WITHDRAW',
          amount: '25',
        });
      },
    );

    it('creates one transaction for parallel identical requests without a nonce', async () => {
      const account = newAccount();
      const responses = await inParallel(() => start({ account }));
      expect(new Set(responses.map((res) => res.body.id)).size).toBe(1);
      expect(await rows(account)).toHaveLength(1);
    });

    it('serves parallel first requests of accounts it has never seen', async () => {
      for (let round = 0; round < 10; round++) {
        const account = newAccount();
        const responses = await inParallel((i) => start({ account, nonce: `n-${i}` }));
        expect(responses.map((res) => res.status)).toEqual(Array(PARALLEL).fill(200));
        expect(await rows(account)).toHaveLength(PARALLEL);
      }
    });

    it('keeps distinct requests apart', async () => {
      const account = newAccount();
      const responses = await Promise.all([
        start({ account, nonce: 'a' }),
        start({ account, nonce: 'b' }),
        start({ account, nonce: 'a', asset_code: 'USD' }),
        start({ account, nonce: 'a' }, 'withdraw'),
        start({ account }),
        start({ account, amount: '26' }),
      ]);
      expect(new Set(responses.map((res) => res.body.id)).size).toBe(6);
      expect(await rows(account)).toHaveLength(6);
    });

    it('replaces an old request without a nonce exactly once', async () => {
      const account = newAccount();
      const old = (await start({ account })).body.id;
      await prisma.transaction.update({
        where: { id: old },
        data: { createdAt: new Date(Date.now() - IMPLICIT_DUPLICATE_WINDOW_MS - 1000) },
      });

      const responses = await inParallel(() => start({ account }));
      const ids = new Set(responses.map((res) => res.body.id));
      expect(ids.size).toBe(1);
      expect(ids.has(old)).toBe(false);
      expect(await rows(account)).toHaveLength(2);
    });

    it('rejects a nonce reused with other parameters or after the transaction finished', async () => {
      const account = newAccount();
      const { id } = (await start({ account, nonce: 'n' })).body;

      const reused = await start({ account, nonce: 'n', amount: '99' });
      expect(reused.status).toBe(409);
      expect(reused.body.code).toBe('NONCE_REUSED');

      await patch(id, { status: 'expired' }).expect(200);
      const finished = await start({ account, nonce: 'n' });
      expect(finished.status).toBe(409);
      expect(finished.body.code).toBe('TRANSACTION_NOT_ACTIVE');
      expect(await rows(account)).toHaveLength(1);
    });
  });

  describe('status transitions', () => {
    const createIn = async (status: string) => {
      const account = newAccount();
      const { id } = (await start({ account, nonce: 'n', on_change_callback: CALLBACK })).body;
      await prisma.transaction.update({ where: { id }, data: { status } });
      return id as string;
    };
    const statusOf = async (id: string) =>
      (await prisma.transaction.findUniqueOrThrow({ where: { id } })).status;

    it('lets exactly one of several conflicting final statuses win', async () => {
      const id = await createIn('PENDING_ANCHOR');
      const finals = ['completed', 'refunded', 'expired', 'error'];
      const responses = await inParallel((i) => patch(id, { status: finals[i] }), finals.length);

      const winners = responses.filter((res) => res.status === 200);
      expect(winners).toHaveLength(1);
      expect(await statusOf(id)).toBe(winners[0].body.status.toUpperCase());
      for (const loser of responses.filter((res) => res !== winners[0])) {
        expect(loser.status).toBe(409);
        expect(loser.body.code).toBe('INVALID_STATUS_TRANSITION');
      }
      expect(notify).toHaveBeenCalledTimes(1);
      expect(redis.publish).toHaveBeenCalledTimes(1);
    });

    it('applies parallel identical updates once and accepts the repeats', async () => {
      const id = await createIn('PENDING_ANCHOR');
      const responses = await inParallel(() => patch(id, { status: 'completed' }));
      expect(responses.map((res) => res.status)).toEqual(Array(PARALLEL).fill(200));
      expect(redis.publish).toHaveBeenCalledTimes(1);
      const real = notify.mock.calls.filter(([input]) => input.previousStatus !== input.nextStatus);
      expect(real).toHaveLength(1);
    });

    it('rejects an invalid transition without changing or announcing anything', async () => {
      const id = await createIn('INCOMPLETE');
      const res = await patch(id, { status: 'completed' });
      expect(res.status).toBe(409);
      expect(res.body).toMatchObject({
        code: 'INVALID_STATUS_TRANSITION',
        details: { current_status: 'incomplete', requested_status: 'completed' },
      });
      expect(await statusOf(id)).toBe('INCOMPLETE');
      expect(notify).not.toHaveBeenCalled();
      expect(redis.publish).not.toHaveBeenCalled();
    });

    it('rejects a stale previous_status', async () => {
      const id = await createIn('PENDING_STELLAR');
      const res = await patch(id, { status: 'completed', previous_status: 'pending_user' });
      expect(res.status).toBe(409);
      expect(res.body.code).toBe('STATUS_CONFLICT');
      expect(await statusOf(id)).toBe('PENDING_STELLAR');
    });
  });

  it('logs the transaction, request and correlation ids', async () => {
    const lines: string[] = [];
    const previousLevel = logger.level;
    logger.level = 'info';
    const transport = logger.transports[0];
    const log = jest
      .spyOn(transport, 'log' as never)
      .mockImplementation(((info: Record<symbol, string>, done: () => void) => {
        lines.push(info[Symbol.for('message')]);
        done();
      }) as never);

    try {
      const send = () =>
        start({ account, nonce: 'log' }).set('X-Request-Id', 'req-1').set('X-Correlation-Id', 'corr-1');
      const account = newAccount();
      const { id } = (await send()).body;
      await send();
      await patch(id, { status: 'completed' }).set('X-Request-Id', 'req-1').set('X-Correlation-Id', 'corr-1');

      for (const message of ['transaction created', 'duplicate request', 'transition rejected']) {
        const line = lines.find((entry) => entry.includes(message));
        expect(line).toBeDefined();
        expect(line).toContain(id);
        expect(line).toContain('req-1');
        expect(line).toContain('corr-1');
      }
    } finally {
      log.mockRestore();
      logger.level = previousLevel;
    }
  });
});
