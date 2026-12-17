import { describe, expect, it } from 'vitest';
import { copyToClipboard, looksLikeSecret, truncateAddress } from './clipboard';

const PUBLIC_KEY = 'GBRPYHIL2CI3FNQ4BXLFMNDLFIMPKVDTLVYS6KDRVREKMY47M0000000';
const SECRET_SEED = 'SBRPYHIL2CI3FNQ4BXLFMNDLFIMPKVDTLVYS6KDRVREKMY47M0000000';

describe('truncateAddress', () => {
  it('keeps the head and tail of a long identifier', () => {
    expect(truncateAddress(PUBLIC_KEY)).toBe('GBRPYHIL...M0000000');
  });

  it('leaves short values untouched', () => {
    expect(truncateAddress('USDC')).toBe('USDC');
    expect(truncateAddress('')).toBe('');
  });

  it('honours custom widths', () => {
    expect(truncateAddress('a'.repeat(20), 4, 4)).toBe('aaaa...aaaa');
  });
});

describe('looksLikeSecret', () => {
  it('flags a stellar secret seed', () => {
    expect(looksLikeSecret(SECRET_SEED)).toBe(true);
  });

  it('flags bearer tokens and labelled secrets', () => {
    expect(looksLikeSecret('eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.abc-_123.def-_456')).toBe(true);
    expect(looksLikeSecret('private_key = 0x1234')).toBe(true);
  });

  it('accepts public identifiers and transaction hashes', () => {
    expect(looksLikeSecret(PUBLIC_KEY)).toBe(false);
    expect(looksLikeSecret('f'.repeat(64))).toBe(false);
  });
});

describe('copyToClipboard', () => {
  const writes: string[] = [];
  Object.defineProperty(navigator, 'clipboard', {
    value: {
      writeText: async (text: string) => {
        writes.push(text);
      },
    },
    configurable: true,
  });

  it('copies a public identifier', async () => {
    expect(await copyToClipboard(PUBLIC_KEY)).toBe(true);
    expect(writes).toEqual([PUBLIC_KEY]);
  });

  it('refuses a secret-shaped value without writing it', async () => {
    expect(await copyToClipboard(SECRET_SEED)).toBe(false);
    expect(writes).toEqual([PUBLIC_KEY]);
  });
});
