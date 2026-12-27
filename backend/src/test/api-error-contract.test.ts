/**
 * Error contract (#1743) and request validation (#1744), exercised through the
 * assembled application so middleware order is covered as well.
 */

import request from 'supertest';
import app from '../index';
import prisma from '../lib/prisma';
import { signToken } from '../services/auth.service';

const ACCOUNT = 'GCM5WPR4DDR24FSAX5LIEM4J7AI3KOWJYANSXEPKYXCSZOTAYXE75AFN';
const bearer = `Bearer ${signToken(ACCOUNT)}`;

const expectContract = (res: request.Response, status: number, code: string) => {
  expect(res.status).toBe(status);
  expect(res.body).toMatchObject({
    code,
    message: expect.any(String),
    requestId: expect.any(String),
    error: expect.any(String),
  });
  expect(res.headers['x-request-id']).toBe(res.body.requestId);
  expect(res.body).not.toHaveProperty('stack');
};

const withNodeEnv = async <T>(env: string | undefined, run: () => Promise<T>): Promise<T> => {
  const previous = process.env.NODE_ENV;
  if (env === undefined) delete process.env.NODE_ENV;
  else process.env.NODE_ENV = env;
  try {
    return await run();
  } finally {
    process.env.NODE_ENV = previous;
  }
};

describe('API error contract', () => {
  afterEach(() => jest.restoreAllMocks());

  it('covers authentication failures', async () => {
    expectContract(await request(app).get('/api/transactions'), 401, 'UNAUTHORIZED');
  });

  it('covers unknown routes', async () => {
    expectContract(await request(app).get('/does-not-exist'), 404, 'NOT_FOUND');
  });

  it('covers missing resources', async () => {
    jest.spyOn(prisma.user, 'findUnique').mockResolvedValue(null);
    const res = await request(app).get('/sep12/customer').query({ account: ACCOUNT });
    expectContract(res, 404, 'NOT_FOUND');
    expect(res.body.error).toBe('Customer not found');
  });

  it('covers malformed JSON', async () => {
    const res = await request(app)
      .post('/sep40/rates')
      .set('Content-Type', 'application/json')
      .send('{"pairs": [');
    expectContract(res, 400, 'INVALID_JSON');
  });

  it('covers oversized JSON bodies', async () => {
    const res = await request(app).post('/sep40/rates').send({ pairs: 'x'.repeat(110 * 1024) });
    expectContract(res, 413, 'PAYLOAD_TOO_LARGE');
  });

  it('echoes a well-formed request id and replaces an unsafe one', async () => {
    const kept = await request(app).get('/does-not-exist').set('X-Request-Id', 'client-id-1');
    expect(kept.body.requestId).toBe('client-id-1');

    const replaced = await request(app).get('/does-not-exist').set('X-Request-Id', 'a b<script>');
    expect(replaced.body.requestId).toMatch(/^[0-9a-f-]{36}$/);
  });

  it.each(['production', undefined])(
    'hides server error detail when NODE_ENV is %s',
    async (env) => {
      const leak = 'connect ECONNREFUSED postgres://user:hunter2@db:5432 SELECT * FROM "User"';
      jest.spyOn(prisma.contractEvent, 'findMany').mockRejectedValue(new Error(leak));
      jest.spyOn(prisma.user, 'findUnique').mockRejectedValue(new Error(leak));

      const res = await withNodeEnv(env, () =>
        request(app).get('/sep12/customer').query({ account: ACCOUNT }),
      );

      expectContract(res, 500, 'INTERNAL_SERVER_ERROR');
      expect(JSON.stringify(res.body)).not.toMatch(/hunter2|SELECT|ECONNREFUSED/);
    },
  );

  it('does not reshape successful responses', async () => {
    const res = await request(app).get('/sep40/pairs');
    expect(res.status).toBe(200);
    expect(res.body).not.toHaveProperty('requestId');
  });
});

type Case = [name: string, method: 'get' | 'post' | 'patch' | 'delete' | 'put', path: string, body: object, field: string];

const relayer = {
  userPublicKey: ACCOUNT,
  spenderPublicKey: ACCOUNT,
  amount: '100',
  nonce: 'nonce-1',
  expiry: 1_800_000_000,
  signature: 'c2ln',
};
const sep31 = {
  asset_code: 'USDC',
  amount: '100',
  sender_info: { first_name: 'A' },
  receiver_info: { first_name: 'B' },
};
const recurring = { destination: ACCOUNT, assetCode: 'XLM', amount: '10', cron: '0 0 * * *' };

describe('Request validation', () => {
  const cases: Case[] = [
    ['auth: malformed account', 'post', '/auth', { account: 'GNOTAKEY' }, 'account'],
    ['auth: non-string transaction', 'post', '/auth/token', { transaction: { $ne: null } }, 'transaction'],
    ['auth: malformed account in the query', 'get', '/auth?account=GNOTAKEY', {}, 'account'],
    ['auth: refresh token of the wrong type', 'post', '/auth/refresh', { refresh_token: 42 }, 'refresh_token'],
    ['sep6: exponent amount', 'get', '/sep6/deposit?asset_code=USDC&amount=1e5', {}, 'amount'],
    ['sep6: http callback', 'get', '/sep6/deposit?asset_code=USDC&callback_url=http%3A%2F%2Fa.example', {}, 'callback_url'],
    ['sep6: page size over the maximum', 'get', '/sep6/transactions?limit=201', {}, 'limit'],
    ['sep12: malformed account', 'get', '/sep12/customer?account=x', {}, 'account'],
    ['sep12: unknown member', 'put', '/sep12/customer', { account: ACCOUNT, 'card.cvc': '123' }, 'card.cvc'],
    ['sep12: malformed upload id', 'post', '/sep12/customer/upload-confirm', { account: ACCOUNT, upload_id: '../x' }, 'upload_id'],
    ['sep24: zero amount', 'post', '/sep24/transactions/deposit/interactive', { asset_code: 'USDC', amount: '0' }, 'amount'],
    ['sep24: script redirect', 'post', '/sep24/transactions/withdraw/interactive', { asset_code: 'USDC', redirect_url: 'javascript:alert(1)' }, 'redirect_url'],
    ['sep24: unknown status', 'patch', '/sep24/transactions/tx1/status', { status: 'free-money' }, 'status'],
    ['sep31: eight decimal places', 'post', '/sep31/transactions', { ...sep31, amount: '1.00000001' }, 'amount'],
    ['sep31: more than Stellar can represent', 'post', '/sep31/transactions', { ...sep31, amount: '922337203685.4775808' }, 'amount'],
    ['sep31: malformed id', 'get', '/sep31/transactions/bad%20id', {}, 'id'],
    ['sep38: negative amount', 'post', '/sep38/quote', { source_asset: 'USDC', destination_asset: 'XLM', source_amount: '-1' }, 'source_amount'],
    ['sep40: pair without a buy asset', 'post', '/sep40/rates', { pairs: [{ sell_asset: 'XLM' }] }, 'pairs.0.buy_asset'],
    ['relayer: numeric amount', 'post', '/api/relayer/approve', { ...relayer, amount: 100 }, 'amount'],
    ['relayer: malformed spender', 'post', '/api/relayer/verify', { ...relayer, spenderPublicKey: 'G' }, 'spenderPublicKey'],
    ['relayer: missing passphrase', 'post', '/api/relayer/submit', { signedTransactionXdr: 'AAAA' }, 'networkPassphrase'],
    ['fees: missing asset', 'get', '/fees/calculate?amount=1', {}, 'asset'],
    ['recurring: malformed destination', 'post', '/api/recurring-payments', { ...recurring, destination: 'G' }, 'destination'],
    ['recurring: negative amount', 'post', '/api/recurring-payments', { ...recurring, amount: '-1' }, 'amount'],
    ['multisig: malformed signer', 'post', '/api/multisig/transactions', { envelopeXdr: 'AAAA', requiredSigners: ['G'], threshold: 1 }, 'requiredSigners.0'],
    ['transactions: unknown status', 'patch', '/api/transactions/tx1/status', { status: 'DONE' }, 'status'],
  ];

  it.each(cases)('%s', async (_name, method, path, body, field) => {
    const res = await request(app)[method](path).set('Authorization', bearer).send(body);

    expectContract(res, 400, 'VALIDATION_ERROR');
    expect(res.body.details.map((issue: { field: string }) => issue.field)).toContain(field);
  });

  it('refuses unknown members on money endpoints', async () => {
    const res = await request(app)
      .post('/api/relayer/approve')
      .send({ ...relayer, isAdmin: true });

    expectContract(res, 400, 'VALIDATION_ERROR');
    expect(res.body.success).toBe(false);
  });

  it('keeps the error tokens SEP clients match on', async () => {
    const missing = await request(app).get('/sep38/price').query({ source_asset: 'USDC' });
    expect(missing.body.error).toBe('missing_required_params');

    const invalid = await request(app).post('/sep40/rates').send({});
    expect(invalid.body.error).toBe('invalid_request');
  });
});
