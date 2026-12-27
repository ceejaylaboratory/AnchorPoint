import { redactSecrets, validateProductionSecrets } from './env';

describe('env secret validation and redaction', () => {
  it('rejects default JWT_SECRET in production', () => {
    expect(() =>
      validateProductionSecrets({
        NODE_ENV: 'production',
        JWT_SECRET: 'stellar-anchor-secret',
        WEBHOOK_SECRET: 'whsec_123',
      }),
    ).toThrow('JWT_SECRET');
  });

  it('requires webhook secrets in production', () => {
    expect(() =>
      validateProductionSecrets({
        NODE_ENV: 'production',
        JWT_SECRET: 'super-secure-prod-jwt-secret',
      }),
    ).toThrow('WEBHOOK_SECRET');
  });

  it('redacts sensitive config keys', () => {
    const out = redactSecrets({
      NODE_ENV: 'production',
      JWT_SECRET: 'my-secret',
      WEBHOOK_SECRET: 'whsec',
    });
    expect(out.JWT_SECRET).toBe('***REDACTED***');
    expect(out.WEBHOOK_SECRET).toBe('***REDACTED***');
    expect(out.NODE_ENV).toBe('production');
  });
});
