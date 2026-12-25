import { describe, it, expect } from 'vitest';
import { normalizeApiError } from './apiErrors';

describe('normalizeApiError', () => {
  it('maps network errors', () => {
    expect(normalizeApiError(new TypeError('Failed to fetch'))).toMatchObject({ kind: 'network' });
  });
  it('maps 401', () => {
    expect(normalizeApiError(null, 401, {})).toMatchObject({ kind: 'unauthorized' });
  });
  it('maps 403', () => {
    expect(normalizeApiError(null, 403, {})).toMatchObject({ kind: 'forbidden' });
  });
  it('maps 422 with field errors', () => {
    expect(normalizeApiError(null, 422, { errors: { amount: 'Required' } })).toMatchObject({ kind: 'validation', fieldErrors: { amount: 'Required' } });
  });
  it('maps 500', () => {
    expect(normalizeApiError(null, 500, {})).toMatchObject({ kind: 'server' });
  });
});
