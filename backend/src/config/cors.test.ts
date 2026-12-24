import { isOriginAllowed, resolveAllowedOrigins } from './cors';

describe('CORS allowlist', () => {
  it('allows configured origins and blocks unknown origins', () => {
    const allowed = resolveAllowedOrigins({
      NODE_ENV: 'production',
      ALLOWED_ORIGINS: 'https://app.anchorpoint.dev, https://admin.anchorpoint.dev',
    });
    expect(isOriginAllowed('https://app.anchorpoint.dev', allowed)).toBe(true);
    expect(isOriginAllowed('https://evil.example', allowed)).toBe(false);
  });

  it('throws in production when no allowlist is configured', () => {
    expect(() =>
      resolveAllowedOrigins({ NODE_ENV: 'production', ALLOWED_ORIGINS: '' }),
    ).toThrow();
  });

  it('strips wildcard origins from allowlist', () => {
    const allowed = resolveAllowedOrigins({
      NODE_ENV: 'development',
      ALLOWED_ORIGINS: '*, https://app.anchorpoint.dev',
    });
    expect(allowed).toEqual(['https://app.anchorpoint.dev']);
  });
});
