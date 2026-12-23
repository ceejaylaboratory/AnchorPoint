import type { Request, Response } from 'express';

jest.mock('../lib/prisma', () => ({
  __esModule: true,
  default: {
    adminConfigAuditLog: { create: jest.fn(), findMany: jest.fn(), count: jest.fn() },
  },
}));
jest.mock('../utils/logger', () => ({
  __esModule: true,
  default: { info: jest.fn(), warn: jest.fn(), error: jest.fn() },
}));

import prisma from '../lib/prisma';
import logger from '../utils/logger';
import { REDACTED } from '../utils/audit-redaction';
import { adminAuditService } from './admin-audit.service';

const table = prisma.adminConfigAuditLog as unknown as Record<'create' | 'findMany' | 'count', jest.Mock>;
const written = () => table.create.mock.calls[0][0].data;

describe('AdminAuditService', () => {
  beforeEach(() => {
    jest.resetAllMocks();
    table.create.mockResolvedValue({ sequence: 7, hash: 'abc' });
  });

  it('records actor, action, target, before/after, ip and request id from a request', async () => {
    const req = {
      headers: { 'user-agent': 'jest', 'x-request-id': 'req-1' },
      ip: '10.0.0.1',
      admin: { id: 'admin-1', email: 'ops@example.com' },
      res: { locals: {} } as Response,
    } as unknown as Request;

    await adminAuditService.recordRequest(req, {
      action: 'ADMIN_TRANSACTION_STATUS_UPDATE',
      targetEntity: 'transaction:42',
      before: { status: 'pending', assetCode: 'USDC' },
      after: { status: 'completed', assetCode: 'USDC' },
    });

    expect(written()).toMatchObject({
      action: 'ADMIN_TRANSACTION_STATUS_UPDATE',
      actorId: 'admin-1',
      actorEmail: 'ops@example.com',
      ipAddress: '10.0.0.1',
      requestId: 'req-1',
      targetEntity: 'transaction:42',
      result: 'success',
    });
    expect(JSON.parse(written().diff)).toEqual({ status: { before: 'pending', after: 'completed' } });
  });

  it('shows that a secret changed without storing either value', async () => {
    await adminAuditService.recordConfigChange({
      action: 'CONFIG_UPDATE',
      before: { JWT_SECRET: 'old-secret-value', WEBHOOK_SECRET: undefined },
      after: { JWT_SECRET: 'new-secret-value', WEBHOOK_SECRET: 'whsec' },
    });

    expect(JSON.parse(written().changedKeys)).toEqual(['JWT_SECRET', 'WEBHOOK_SECRET']);
    expect(JSON.parse(written().diff)).toEqual({
      JWT_SECRET: { before: REDACTED, after: REDACTED },
      WEBHOOK_SECRET: { after: REDACTED },
    });
    expect(JSON.stringify([table.create.mock.calls, (logger.info as jest.Mock).mock.calls])).not.toMatch(
      /old-secret|new-secret|whsec/,
    );
  });

  it('logs the chain position so it can be checked outside the database', async () => {
    await adminAuditService.recordConfigChange({ action: 'CONFIG_UPDATE' });
    expect(logger.info).toHaveBeenCalledWith(
      expect.any(String),
      expect.objectContaining({ sequence: 7, hash: 'abc' }),
    );
  });

  it('reports a failed write without failing the audited operation', async () => {
    table.create.mockRejectedValue(new Error('db down'));
    await expect(adminAuditService.recordConfigChange({ action: 'CONFIG_UPDATE' })).resolves.toBeUndefined();
    expect(logger.error).toHaveBeenCalled();
  });

  it('filters, caps the page size and redacts entries that predate redaction', async () => {
    table.findMany.mockResolvedValue([
      { id: '1', changedKeys: null, metadata: null, diff: '{"JWT_SECRET":{"before":"leaked-a","after":"leaked-b"}}' },
    ]);
    table.count.mockResolvedValue(1);

    const page = await adminAuditService.listAuditLogs({
      targetEntity: 'transaction:42',
      requestId: 'req-1',
      result: 'failure',
      limit: 5000,
      offset: 10,
    });

    expect(table.findMany).toHaveBeenCalledWith({
      where: { targetEntity: 'transaction:42', requestId: 'req-1', result: 'failure' },
      orderBy: { sequence: 'desc' },
      take: 200,
      skip: 10,
    });
    expect(page.total).toBe(1);
    expect(JSON.stringify(page)).not.toContain('leaked');
  });
});
