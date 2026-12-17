import { describe, expect, it } from 'vitest';
import BigNumber from 'bignumber.js';
import {
  ASSET_DECIMALS,
  FIAT_DECIMALS,
  formatAmount,
  formatCompactFiatAmount,
  formatCryptoAmount,
  formatFiatAmount,
  getAssetDecimals,
  getFiatDecimals,
} from './amountFormat';

describe('amountFormat configuration', () => {
  it('exposes per-asset and per-fiat precision', () => {
    expect(ASSET_DECIMALS.XLM).toBe(7);
    expect(ASSET_DECIMALS.USDC).toBe(2);
    expect(FIAT_DECIMALS.USD).toBe(2);
    expect(FIAT_DECIMALS.JPY).toBe(0);
    expect(getAssetDecimals('usdc')).toBe(2);
    expect(getAssetDecimals('UNKNOWN')).toBe(7);
    expect(getAssetDecimals()).toBe(7);
    expect(getFiatDecimals('jpy')).toBe(0);
    expect(getFiatDecimals('USD')).toBe(2);
    expect(getFiatDecimals('UNKNOWN')).toBe(2);
  });
});

describe('formatAmount rounding', () => {
  it('rounds half up at the requested precision without float drift', () => {
    expect(formatAmount('1.005', { minDecimals: 2, maxDecimals: 2 })).toBe('1.01');
    expect(formatAmount('1.004', { minDecimals: 2, maxDecimals: 2 })).toBe('1.00');
    expect(formatAmount('0.1', { minDecimals: 2, maxDecimals: 2 })).toBe('0.10');
    expect(formatAmount(0.1 + 0.2, { minDecimals: 2, maxDecimals: 2 })).toBe('0.30');
    expect(formatAmount('2.675', { minDecimals: 2, maxDecimals: 2 })).toBe('2.68');
  });

  it('supports explicit rounding down (Stellar stroop truncation)', () => {
    expect(
      formatAmount('1.23456789', {
        minDecimals: 0,
        maxDecimals: 7,
        roundingMode: BigNumber.ROUND_DOWN,
      }),
    ).toBe('1.2345678');
  });

  it('trims trailing zeros down to minDecimals but respects fixed precision', () => {
    expect(formatAmount('100.5000')).toBe('100.5');
    expect(formatAmount('1.0', { minDecimals: 2, maxDecimals: 2 })).toBe('1.00');
    expect(formatAmount(0, { minDecimals: 2, maxDecimals: 2 })).toBe('0.00');
    expect(formatAmount('1234.5600', { decimals: 4, minDecimals: 0 })).toBe('1,234.56');
  });

  it('never renders negative zero', () => {
    expect(formatAmount('-0.0000001', { minDecimals: 2, maxDecimals: 2 })).toBe('0.00');
    expect(formatAmount('-0.0000001', { minDecimals: 0, maxDecimals: 7 })).toBe('0');
    expect(formatAmount('-1.2', { minDecimals: 2, maxDecimals: 2 })).toBe('-1.20');
  });
});

describe('formatAmount large and small values', () => {
  it('keeps small crypto values in plain decimal notation', () => {
    expect(formatCryptoAmount('0.0000001', { asset: 'XLM' })).toBe('0.0000001');
    expect(formatCryptoAmount(0.0000001, { asset: 'XLM' })).toBe('0.0000001');
    expect(formatCryptoAmount('0.00002', { asset: 'XLM' })).toBe('0.00002');
    expect(formatCryptoAmount('0.00000009', { asset: 'XLM' })).toBe('0.0000001');
  });

  it('keeps large balances exact and grouped', () => {
    expect(formatCryptoAmount('12345678901234567890.1234567', { asset: 'XLM' })).toBe(
      '12,345,678,901,234,567,890.1234567',
    );
    expect(formatAmount('12345678901234567890.12', { minDecimals: 2, maxDecimals: 2 })).toBe(
      '12,345,678,901,234,567,890.12',
    );
    expect(formatAmount('1e21', { minDecimals: 2, maxDecimals: 2 })).toBe(
      '1,000,000,000,000,000,000,000.00',
    );
    expect(formatAmount('1e-7', { minDecimals: 0, maxDecimals: 7 })).toBe('0.0000001');
  });

  it('rounds values at asset precision', () => {
    expect(formatCryptoAmount('1.005', { asset: 'USDC' })).toBe('1.01');
    expect(formatCryptoAmount('1.004', { asset: 'USDC' })).toBe('1');
    expect(formatCryptoAmount('0.12345678', { asset: 'XLM' })).toBe('0.1234568');
    expect(formatCryptoAmount('1.2345', { asset: 'USDC', decimals: 4 })).toBe('1.2345');
  });
});

describe('formatCryptoAmount and formatFiatAmount', () => {
  it('formats fiat with fixed precision and symbol handling', () => {
    expect(formatFiatAmount(1237.5)).toBe('1,237.50');
    expect(formatFiatAmount('1237.5', { currency: 'USD', showSymbol: true })).toBe('$1,237.50');
    expect(formatFiatAmount('1234.5', { currency: 'JPY' })).toBe('1,235');
    expect(formatFiatAmount('-5', { currency: 'USD', showSymbol: true })).toBe('-$5.00');
    expect(formatFiatAmount('5', { currency: 'EUR', showSymbol: true })).toBe('5.00 EUR');
    expect(formatFiatAmount('1.999', { decimals: 1, minDecimals: 1 })).toBe('2.0');
  });

  it('uses locale-specific separators', () => {
    expect(formatAmount('1234567.89', { minDecimals: 2, maxDecimals: 2, locale: 'de-DE' })).toBe(
      '1.234.567,89',
    );
    expect(formatAmount('1234567.89', { minDecimals: 2, maxDecimals: 2, useGrouping: false })).toBe(
      '1234567.89',
    );
    expect(formatAmount('1234.5', { locale: 'not-a-locale' })).toBe('1,234.5');
  });

  it('uses safe fallbacks for missing or invalid values', () => {
    expect(formatAmount(null)).toBe('0');
    expect(formatAmount(undefined)).toBe('0');
    expect(formatAmount('')).toBe('0');
    expect(formatAmount('not-a-number')).toBe('0');
    expect(formatAmount(Number.NaN, { fallback: '—' })).toBe('—');
    expect(formatAmount(Number.POSITIVE_INFINITY, { fallback: '—' })).toBe('—');
    expect(formatFiatAmount(null, { fallback: '0.00' })).toBe('0.00');
  });

  it('formats compact fiat values with decimal rounding', () => {
    expect(formatCompactFiatAmount('1250000')).toBe('$1.3M');
    expect(formatCompactFiatAmount('12500')).toBe('$13K');
    expect(formatCompactFiatAmount('2500000000')).toBe('$2.5B');
    expect(formatCompactFiatAmount('950.5')).toBe('$950.50');
    expect(formatCompactFiatAmount('-1500')).toBe('-$2K');
  });
});
