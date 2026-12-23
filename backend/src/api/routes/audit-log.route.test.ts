import express from 'express';
import request from 'supertest';

jest.mock('../../lib/prisma', () => ({
  __esModule: true,
  default: {
    adminUser: { findFirst: jest.fn() },
    adminConfigAuditLog: { findMany: jest.fn(), count: jest.fn() },
    $queryRaw: jest.fn(),
  },
}));
jest.mock('../../config/queue', () => ({}));
jest.mock('../../services/sep31CallbackNotifier', () => ({ createCallbackNotifier: jest.fn() }));

import prisma from '../../lib/prisma';
import { signAccessToken } from '../../services/auth.service';
import adminRouter from './admin.route';
import configRouter from './config.route';

const db = prisma as any;
const app = express();
app.use('/api/admin', adminRouter);
app.use('/api/config', configRouter);

const asAdmin = (url: string) =>
  request(app).get(url).set('Authorization', `Bearer ${signAccessToken('admin-1')}`);

describe('audit log endpoints', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    db.adminUser.findFirst.mockResolvedValue({ id: 'admin-1', email: 'a@example.com', role: 'READ_ONLY' });
    db.adminConfigAuditLog.findMany.mockResolvedValue([{ id: 'e1', action: 'ADMIN_LOGIN' }]);
    db.adminConfigAuditLog.count.mockResolvedValue(41);
  });

  describe.each(['/api/admin/audit-logs', '/api/admin/audit-logs/verify', '/api/config/audit-logs'])(
    'GET %s',
    (url) => {
      it('requires a token', async () => {
        expect((await request(app).get(url)).status).toBe(401);
      });

      it('rejects a valid token that does not belong to an admin', async () => {
        db.adminUser.findFirst.mockResolvedValue(null);
        expect((await asAdmin(url)).status).toBe(403);
        expect(db.adminConfigAuditLog.findMany).not.toHaveBeenCalled();
      });
    },
  );

  it('filters and paginates', async () => {
    const res = await asAdmin(
      '/api/admin/audit-logs?targetEntity=transaction:42&requestId=r1&result=success&startDate=2026-01-01&limit=20&offset=20',
    );

    expect(res.status).toBe(200);
    expect(res.body.pagination).toEqual({ total: 41, limit: 20, offset: 20 });
    expect(db.adminConfigAuditLog.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: {
          targetEntity: 'transaction:42',
          requestId: 'r1',
          result: 'success',
          createdAt: { gte: new Date('2026-01-01') },
        },
        take: 20,
        skip: 20,
      }),
    );
  });

  it.each(['limit=abc', 'limit=0', 'offset=-1', 'result=maybe', 'startDate=nope'])('rejects %s', async (query) => {
    expect((await asAdmin(`/api/admin/audit-logs?${query}`)).status).toBe(400);
  });

  it('reports the state of the hash chain', async () => {
    const status = { valid: false, entries: 9, brokenAt: 4, headHash: 'ff' };
    db.$queryRaw.mockResolvedValue([status]);

    const res = await asAdmin('/api/admin/audit-logs/verify');
    expect(res.status).toBe(200);
    expect(res.body.data).toEqual(status);
  });
});
