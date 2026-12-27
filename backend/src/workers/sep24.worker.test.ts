import { sep24Worker } from './sep24.worker';
import { Sep24Service } from '../services/sep24.service';
import { transitionSep24Transaction } from '../services/sep24-transaction.service';
import { AppError } from '../api/middleware/error.middleware';
import prisma from '../lib/prisma';

jest.mock('../lib/prisma', () => ({
  transaction: {
    findMany: jest.fn(),
  },
}));

jest.mock('../services/sep24-transaction.service', () => ({
  transitionSep24Transaction: jest.fn(),
}));

jest.mock('../services/sep24.service', () => ({
  Sep24Service: {
    notifyClaimableBalance: jest.fn(),
    getCallback: jest.fn(),
  },
}));

describe('Sep24Worker', () => {
  beforeEach(() => {
    jest.clearAllMocks();
  });

  describe('processDepositClaimable', () => {
    it('should update transaction status and notify claimable balance', async () => {
      (Sep24Service.notifyClaimableBalance as jest.Mock).mockResolvedValueOnce({
        delivered: true,
        attempts: 1,
        idempotencyKey: 'sep24:tx-123:claimable',
      });

      const result = await sep24Worker.processDepositClaimable(
        'tx-123',
        'claimable-id-456',
        'https://partner.com/cb'
      );

      expect(result).toBe(true);
      expect(transitionSep24Transaction).toHaveBeenCalledWith('tx-123', 'pending_external', {
        claimableBalanceId: 'claimable-id-456',
      });
      expect(Sep24Service.notifyClaimableBalance).toHaveBeenCalledWith(
        'tx-123',
        'claimable-id-456',
        'https://partner.com/cb'
      );
    });

    it('does not notify when the transaction can no longer become claimable', async () => {
      (transitionSep24Transaction as jest.Mock).mockRejectedValueOnce(
        new AppError('finished', 409, 'INVALID_STATUS_TRANSITION')
      );

      expect(await sep24Worker.processDepositClaimable('tx-123', 'claimable-id-456')).toBe(false);
      expect(Sep24Service.notifyClaimableBalance).not.toHaveBeenCalled();
    });

    it('should return false if notification fails', async () => {
      (Sep24Service.notifyClaimableBalance as jest.Mock).mockRejectedValueOnce(
        new Error('Delivery error')
      );

      const result = await sep24Worker.processDepositClaimable(
        'tx-123',
        'claimable-id-456'
      );

      expect(result).toBe(false);
    });
  });

  describe('processPendingClaimableDeposits', () => {
    it('should query pending deposits and notify subscribers with stored callback', async () => {
      (prisma.transaction.findMany as jest.Mock).mockResolvedValueOnce([
        { id: 'tx-1', type: 'DEPOSIT', status: 'PENDING_EXTERNAL' },
      ]);

      (Sep24Service.getCallback as jest.Mock).mockResolvedValueOnce({
        callbackUrl: 'https://client.com/webhook',
        claimableBalanceId: 'claim-bal-1',
        kind: 'deposit',
      });

      (Sep24Service.notifyClaimableBalance as jest.Mock).mockResolvedValueOnce({
        delivered: true,
      });

      const count = await sep24Worker.processPendingClaimableDeposits();
      expect(count).toBe(1);
      expect(Sep24Service.notifyClaimableBalance).toHaveBeenCalledWith(
        'tx-1',
        'claim-bal-1',
        'https://client.com/webhook'
      );
    });
  });
});
