import request from 'supertest';
import express, { Express } from 'express';
import sep12Router from './sep12.route';

jest.mock('../middleware/auth.middleware', () => ({
  authMiddleware: jest.fn((req, res, next) => {
    if (!req.headers.authorization) {
      return res.status(401).json({ error: 'Unauthorized' });
    }
    req.user = { publicKey: req.params.account };
    return next();
  }),
}));

jest.mock('../../lib/prisma', () => ({
  __esModule: true,
  default: {
    user: {
      findUnique: jest.fn(),
    },
    kycCustomer: {
      updateMany: jest.fn().mockResolvedValue({ count: 1 }),
    },
  },
}));

jest.mock('../../services/data-retention.service', () => ({
  ...jest.requireActual('../../services/data-retention.service'),
  queueKycDocumentPurge: jest.fn().mockResolvedValue(undefined),
}));

describe('SEP-12 DELETE /customer/:account', () => {
  let app: Express;

  beforeAll(() => {
    app = express();
    app.use(express.json());
    app.use('/sep12', sep12Router);
  });

  beforeEach(() => {
    jest.clearAllMocks();
  });

  it('should return 401 without auth', async () => {
    const res = await request(app).delete('/sep12/customer/GCM5WPR4DDR24FSAX5LIEM4J7AI3KOWJYANSXEPKYXCSZOTAYXE75AFN');
    expect(res.status).toBe(401);
  });

  it('should return 400 for invalid stellar account', async () => {
    const res = await request(app)
      .delete('/sep12/customer/invalid')
      .set('Authorization', 'Bearer token');
    expect(res.status).toBe(400);
    expect(res.body.error).toBe('account must be a valid Stellar public key');
  });

  it('should return 404 when customer not found', async () => {
    const prisma = require('../../lib/prisma').default;
    prisma.user.findUnique.mockResolvedValue(null);

    const res = await request(app)
      .delete('/sep12/customer/GCM5WPR4DDR24FSAX5LIEM4J7AI3KOWJYANSXEPKYXCSZOTAYXE75AFN')
      .set('Authorization', 'Bearer token');
    expect(res.status).toBe(404);
    expect(res.body.error).toBe('Customer not found');
  });

  it('should return 200 on successful soft-delete', async () => {
    const prisma = require('../../lib/prisma').default;
    prisma.user.findUnique.mockResolvedValue({ id: 'user-123', publicKey: 'GCM5WPR4DDR24FSAX5LIEM4J7AI3KOWJYANSXEPKYXCSZOTAYXE75AFN' });

    const res = await request(app)
      .delete('/sep12/customer/GCM5WPR4DDR24FSAX5LIEM4J7AI3KOWJYANSXEPKYXCSZOTAYXE75AFN')
      .set('Authorization', 'Bearer token');
    expect(res.status).toBe(200);
    expect(prisma.kycCustomer.updateMany).toHaveBeenCalled();
  });
});
