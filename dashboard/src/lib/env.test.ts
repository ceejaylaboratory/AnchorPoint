import { describe, it, expect } from 'vitest';
import { validateDashboardEnv } from './env';

describe('validateDashboardEnv', () => {
  it('returns warnings/errors array', () => {
    expect(Array.isArray(validateDashboardEnv())).toBe(true);
  });
});
