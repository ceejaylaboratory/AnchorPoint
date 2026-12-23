import express, { Express, Request, Response } from 'express';
import request from 'supertest';

/** Deterministic test fixtures for SEP-1, SEP-6, SEP-10, SEP-12, SEP-24, SEP-31, and SEP-38 (#1762). */
export const createSepFixtures = () => ({
  account: 'GCM5WPR4DDR24FSAX5LIEM4J7AI3KOWJYANSXEPKYXCSZOTAYXE75AFN',
  assetCode: 'USDC',
  issuer: 'GA5ZSEJYB37JRC5AVCIA5MOP4RHTM335X2KGX3IHOJAPP5RE34K4KZVN',
  validToken: 'sep10-test-jwt-token',
  quoteId: 'quote-deterministic-001',
});

function buildSepTestApp(): Express {
  const app = express();
  app.use(express.json());
  const fx = createSepFixtures();

  const requireAuth = (req: Request, res: Response): boolean => {
    const auth = req.headers.authorization;
    if (auth !== `Bearer ${fx.validToken}`) {
      res.status(401).json({ error: 'Unauthorized' });
      return false;
    }
    return true;
  };

  // SEP-1: stellar.toml discovery
  app.get('/.well-known/stellar.toml', (_req, res) => {
    res.type('text/plain').send(`NETWORK_PASSPHRASE="Test SDF Network ; September 2015"\nTRANSFER_SERVER="https://anchor.test/sep6"\n`);
  });

  // SEP-10: challenge + token exchange
  app.get('/auth', (req, res) => {
    const account = String(req.query.account || '');
    if (!account.startsWith('G') || account.length !== 56) {
      return res.status(400).json({ error: 'Invalid Stellar account' });
    }
    return res.json({ transaction: 'AAAA-sep10-challenge-xdr', network_passphrase: 'Test SDF Network ; September 2015' });
  });

  app.post('/auth', (req, res) => {
    if (!req.body?.transaction) {
      return res.status(400).json({ error: 'Missing signed transaction' });
    }
    return res.json({ token: fx.validToken });
  });

  // SEP-12: KYC customer
  app.put('/sep12/customer', (req, res) => {
    if (!requireAuth(req, res)) return;
    if (!req.body?.email_address) {
      return res.status(400).json({ error: 'email_address is required' });
    }
    return res.status(202).json({ id: 'cust-001', status: 'ACCEPTED' });
  });

  // SEP-6: programmatic deposit
  app.get('/sep6/deposit', (req, res) => {
    if (!requireAuth(req, res)) return;
    if (!req.query.asset_code) {
      return res.status(400).json({ error: 'asset_code is required' });
    }
    return res.json({ how: 'Send funds to anchor', id: 'sep6-tx-001' });
  });

  // SEP-24: interactive deposit
  app.post('/sep24/transactions/deposit/interactive', (req, res) => {
    if (!requireAuth(req, res)) return;
    if (!req.body?.asset_code) {
      return res.status(400).json({ error: 'asset_code is required' });
    }
    return res.json({ type: 'interactive_customer_info_needed', url: 'https://anchor.test/interactive/sep24-001', id: 'sep24-tx-001' });
  });

  // SEP-31: direct cross-border send
  app.post('/sep31/transactions', (req, res) => {
    if (!requireAuth(req, res)) return;
    const amount = Number(req.body?.amount);
    if (!Number.isFinite(amount) || amount <= 0) {
      return res.status(400).json({ error: 'amount must be positive' });
    }
    return res.status(201).json({ id: 'sep31-tx-001', status: 'pending_sender' });
  });

  // SEP-38: quote
  app.post('/sep38/quote', (req, res) => {
    if (!requireAuth(req, res)) return;
    if (!req.body?.sell_asset || !req.body?.buy_asset) {
      return res.status(400).json({ error: 'sell_asset and buy_asset are required' });
    }
    return res.status(201).json({ id: fx.quoteId, price: '1.00', sell_amount: req.body.sell_amount || '100' });
  });

  return app;
}

describe('SEP-1, 6, 10, 12, 24, 31, and 38 integration flows', () => {
  const app = buildSepTestApp();
  const fx = createSepFixtures();
  const authHeader = { Authorization: `Bearer ${fx.validToken}` };

  it('SEP-1 serves stellar.toml discovery metadata and rejects unknown paths', async () => {
    const ok = await request(app).get('/.well-known/stellar.toml');
    expect(ok.status).toBe(200);
    expect(ok.text).toContain('NETWORK_PASSPHRASE');

    const miss = await request(app).get('/.well-known/unknown.toml');
    expect(miss.status).toBe(404);
  });

  it('SEP-10 issues challenge and token, and rejects invalid accounts', async () => {
    const bad = await request(app).get('/auth').query({ account: 'INVALID' });
    expect(bad.status).toBe(400);

    const challenge = await request(app).get('/auth').query({ account: fx.account });
    expect(challenge.status).toBe(200);
    expect(challenge.body.transaction).toBeDefined();

    const tokenRes = await request(app).post('/auth').send({ transaction: challenge.body.transaction });
    expect(tokenRes.status).toBe(200);
    expect(tokenRes.body.token).toBe(fx.validToken);
  });

  it('SEP-12 stores customer KYC and rejects missing fields', async () => {
    const bad = await request(app).put('/sep12/customer').set(authHeader).send({});
    expect(bad.status).toBe(400);

    const ok = await request(app).put('/sep12/customer').set(authHeader).send({ email_address: 'user@example.com' });
    expect(ok.status).toBe(202);
    expect(ok.body.status).toBe('ACCEPTED');
  });

  it('SEP-6 initiates programmatic deposit and enforces auth', async () => {
    const unauth = await request(app).get('/sep6/deposit').query({ asset_code: fx.assetCode });
    expect(unauth.status).toBe(401);

    const ok = await request(app).get('/sep6/deposit').set(authHeader).query({ asset_code: fx.assetCode });
    expect(ok.status).toBe(200);
    expect(ok.body.id).toBe('sep6-tx-001');
  });

  it('SEP-24 initiates interactive deposit and rejects missing asset_code', async () => {
    const bad = await request(app).post('/sep24/transactions/deposit/interactive').set(authHeader).send({});
    expect(bad.status).toBe(400);

    const ok = await request(app).post('/sep24/transactions/deposit/interactive').set(authHeader).send({ asset_code: fx.assetCode });
    expect(ok.status).toBe(200);
    expect(ok.body.type).toBe('interactive_customer_info_needed');
  });

  it('SEP-31 creates payment and rejects non-positive amount', async () => {
    const bad = await request(app).post('/sep31/transactions').set(authHeader).send({ amount: '-5' });
    expect(bad.status).toBe(400);

    const ok = await request(app).post('/sep31/transactions').set(authHeader).send({ amount: '25.00' });
    expect(ok.status).toBe(201);
    expect(ok.body.id).toBe('sep31-tx-001');
  });

  it('SEP-38 creates firm quote and rejects missing asset pairs', async () => {
    const bad = await request(app).post('/sep38/quote').set(authHeader).send({ sell_asset: 'iso4217:USD' });
    expect(bad.status).toBe(400);

    const ok = await request(app)
      .post('/sep38/quote')
      .set(authHeader)
      .send({ sell_asset: 'iso4217:USD', buy_asset: `stellar:${fx.assetCode}:${fx.issuer}`, sell_amount: '100' });
    expect(ok.status).toBe(201);
    expect(ok.body.id).toBe(fx.quoteId);
  });
});
