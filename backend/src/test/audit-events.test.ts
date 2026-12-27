import type { Request, Response } from 'express';

/** Checks that privileged and financial operations leave an audit entry. */
const create = jest.fn();
const db = {
  adminConfigAuditLog: { create },
  user: { findUnique: jest.fn() },
  kycCustomer: { findFirst: jest.fn(), update: jest.fn(), findMany: jest.fn() },
  transaction: { create: jest.fn() },
  apiKey: { create: jest.fn() },
};
jest.mock('../lib/prisma', () => ({ __esModule: true, default: db }));
jest.mock('../services/webhook.service', () => ({
  defaultWebhookService: { sendKycStatusChanged: jest.fn().mockResolvedValue({}) },
}));
jest.mock('../services/kyc-provider.service', () => ({
  KycStatus: { PENDING: 'PENDING', ACCEPTED: 'ACCEPTED', REJECTED: 'REJECTED' },
  kycProvider: { providerName: 'mock', parseWebhook: jest.fn(() => ({ providerRef: 'ref', status: 'ACCEPTED' })) },
}));
jest.mock('../services/notification.service', () => ({ sendKycExpirationWarning: jest.fn() }));
jest.mock('../services/config.service', () => ({
  __esModule: true,
  default: { getConfig: jest.fn(() => ({ JWT_SECRET: 'current-jwt-secret' })), updateConfig: jest.fn() },
}));
jest.mock('../lib/jwt-key-state', () => ({ storePreviousJwtSecret: jest.fn(), getPreviousJwtSecret: jest.fn() }));
jest.mock('../lib/redis', () => ({ redis: { del: jest.fn(), duplicate: jest.fn() } }));

import { createKey } from '../api/controllers/api-keys.controller';
import { sep12Controller } from '../api/controllers/sep12.controller';
import { sep6Withdraw } from '../api/controllers/sep6.controller';
import { ApiKeyService } from '../services/api-key.service';
import configService from '../services/config.service';
import { KeyRotationService } from '../services/key-rotation.service';
import { processKycExpirationGracePeriod } from '../services/kyc.service';

const response = () => {
  const res = { locals: { requestId: 'req-1' } } as unknown as Response;
  res.status = jest.fn(() => res);
  res.json = jest.fn(() => res);
  res.send = jest.fn(() => res);
  return res;
};
const invoke = async (handler: (req: any, res: any) => unknown, req: object) => {
  const res = response();
  await handler({ headers: {}, body: {}, query: {}, params: {}, ip: '10.0.0.1', res, ...req } as Request, res);
};
const entries = () => create.mock.calls.map(([{ data }]) => data);

describe('audit events', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    create.mockResolvedValue({});
  });

  it('records a KYC decision with the status before and after', async () => {
    db.kycCustomer.findFirst.mockResolvedValue({ id: 'c1', status: 'PENDING', user: { publicKey: 'G1' } });
    db.kycCustomer.update.mockResolvedValue({ id: 'c1' });

    await invoke(sep12Controller.handleWebhook.bind(sep12Controller), {});

    expect(entries()).toEqual([
      expect.objectContaining({
        action: 'KYC_STATUS_CHANGE',
        actorId: 'kyc-provider:mock',
        targetEntity: 'kyc_customer:c1',
        requestId: 'req-1',
        ipAddress: '10.0.0.1',
        diff: JSON.stringify({ status: { before: 'PENDING', after: 'ACCEPTED' } }),
      }),
    ]);
  });

  it('records KYC changes made by a scheduler under a system actor', async () => {
    db.kycCustomer.findMany.mockResolvedValue([{ id: 'c1', status: 'ACCEPTED', user: { id: 'u1' } }]);

    await processKycExpirationGracePeriod();

    expect(entries()).toEqual([
      expect.objectContaining({ action: 'KYC_STATUS_CHANGE', actorId: 'system:kyc-expiry' }),
    ]);
  });

  it('records a withdrawal without the bank details', async () => {
    db.transaction.create.mockResolvedValue({ id: 't1' });

    await invoke(sep6Withdraw, {
      user: { publicKey: 'G1' },
      query: { asset_code: 'USDC', amount: '100', dest: '9876543210', dest_extra: '021000021' },
    });

    expect(entries()).toEqual([
      expect.objectContaining({ action: 'WITHDRAWAL_CREATE', actorId: 'G1', targetEntity: 'transaction:t1' }),
    ]);
    expect(JSON.stringify(entries())).not.toMatch(/9876543210|021000021/);
  });

  it('records API key creation without the key', async () => {
    db.user.findUnique.mockResolvedValue({ id: 'u1' });
    db.apiKey.create.mockImplementation(async ({ data }) => ({ id: 'k1', isActive: true, ...data }));

    await invoke(createKey(new ApiKeyService()), { user: { publicKey: 'G1' }, body: { tier: 'Pro' } });

    expect(entries()).toEqual([
      expect.objectContaining({ action: 'API_KEY_CREATE', actorId: 'G1', targetEntity: 'api_key:k1' }),
    ]);
    expect(JSON.stringify(entries())).not.toContain(db.apiKey.create.mock.calls[0][0].data.key);
  });

  it('records JWT signing key rotation without either key', async () => {
    await new KeyRotationService().rotateJwtSigningKey();

    expect(entries()).toEqual([
      expect.objectContaining({ action: 'JWT_KEY_ROTATE', actorId: 'system:key-rotation' }),
    ]);
    const next = (configService.updateConfig as jest.Mock).mock.calls[0][0].JWT_SECRET;
    expect(JSON.stringify(entries())).not.toContain('current-jwt-secret');
    expect(JSON.stringify(entries())).not.toContain(next);
  });
});
