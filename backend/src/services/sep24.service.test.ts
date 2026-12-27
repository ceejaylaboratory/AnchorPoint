import { Sep24Service, toSep24Timestamp } from './sep24.service';

jest.mock('./sep24CallbackNotifier', () => ({
  notifySep24StatusChange: jest.fn().mockResolvedValue({ delivered: true, skipped: false, attempts: 1 }),
}));

describe('Sep24Service', () => {
  describe('validateCallbackUrl', () => {
    it('returns false for empty url', () => {
      expect(Sep24Service.validateCallbackUrl('', ['example.com'])).toBe(false);
    });

    it('returns false for invalid url string', () => {
      expect(Sep24Service.validateCallbackUrl('not-a-url', ['example.com'])).toBe(false);
    });

    it('returns false for non http/https protocols', () => {
      expect(Sep24Service.validateCallbackUrl('ftp://example.com', ['example.com'])).toBe(false);
      expect(Sep24Service.validateCallbackUrl('javascript:alert(1)', ['example.com'])).toBe(false);
    });

    it('returns true if allowedDomains is empty', () => {
      expect(Sep24Service.validateCallbackUrl('https://malicious.com', [])).toBe(true);
    });

    it('returns true if domain exactly matches a whitelist entry', () => {
      expect(Sep24Service.validateCallbackUrl('https://example.com/callback', ['example.com'])).toBe(true);
    });

    it('returns true if domain is a subdomain of a whitelist entry', () => {
      expect(Sep24Service.validateCallbackUrl('https://sub.example.com/callback', ['example.com'])).toBe(true);
    });

    it('returns false if domain does not match whitelist', () => {
      expect(Sep24Service.validateCallbackUrl('https://malicious.com/callback', ['example.com'])).toBe(false);
      expect(Sep24Service.validateCallbackUrl('https://example.com.malicious.com/callback', ['example.com'])).toBe(false);
    });

    it('handles multiple allowed domains and case insensitivy', () => {
      const allowed = ['example.com', 'Wallet.org'];
      expect(Sep24Service.validateCallbackUrl('https://Example.COM/cb', allowed)).toBe(true);
      expect(Sep24Service.validateCallbackUrl('https://my.wallet.org/cb', allowed)).toBe(true);
      expect(Sep24Service.validateCallbackUrl('https://other.org/cb', allowed)).toBe(false);
    });
  });

  describe('toSep24Timestamp', () => {
    it('returns Unix timestamp in seconds for a Date', () => {
      expect(toSep24Timestamp(new Date('2000-01-01T00:00:00Z'))).toBe(946684800);
    });

    it('returns 0 for null', () => {
      expect(toSep24Timestamp(null)).toBe(0);
    });
  });

  describe('notifyClaimableBalance', () => {
    it('stores claimable balance ID and dispatches webhook', async () => {
      const mockRedisService = {
        getJSON: jest.fn().mockResolvedValue({
          callbackUrl: 'https://client.com/webhook',
          kind: 'deposit',
          assetCode: 'USDC',
          amount: '50.00',
        }),
        setJSON: jest.fn().mockResolvedValue(undefined),
      };

      const result = await Sep24Service.notifyClaimableBalance(
        'tx-test-123',
        '00000000claimable123',
        undefined,
        mockRedisService as any
      );

      expect(mockRedisService.setJSON).toHaveBeenCalledWith(
        'sep24:callback:tx-test-123',
        expect.objectContaining({
          claimableBalanceId: '00000000claimable123',
        }),
        86400
      );
      expect(result).toBeDefined();
    });

    it('returns skipped when no callback URL is available', async () => {
      const mockRedisService = {
        getJSON: jest.fn().mockResolvedValue(null),
        setJSON: jest.fn().mockResolvedValue(undefined),
      };

      const result = await Sep24Service.notifyClaimableBalance(
        'tx-test-no-cb',
        'claimable-id',
        undefined,
        mockRedisService as any
      );

      expect(result.delivered).toBe(false);
      expect(result.skipped).toBe(true);
    });
  });
});