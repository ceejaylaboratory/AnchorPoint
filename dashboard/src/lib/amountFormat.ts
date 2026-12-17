import BigNumber from 'bignumber.js';

/**
 * Central money formatter for the dashboard.
 *
 * All rounding happens on decimal strings via BigNumber, so displayed amounts
 * never inherit binary floating-point artefacts (for example 0.1 + 0.2) and
 * never fall back to scientific notation for normal values.
 */

export type AmountInput = BigNumber | string | number | null | undefined;

export const DEFAULT_LOCALE = 'en-US';
export const DEFAULT_CRYPTO_DECIMALS = 7;
export const DEFAULT_FIAT_DECIMALS = 2;

/** Display precision for supported crypto assets (Stellar asset precision). */
export const ASSET_DECIMALS: Readonly<Record<string, number>> = {
  XLM: 7,
  USDC: 2,
  EURT: 2,
  EURC: 2,
  ARST: 2,
  AQUA: 7,
  yXLM: 7,
};

/** Minor-unit precision for supported fiat currencies. */
export const FIAT_DECIMALS: Readonly<Record<string, number>> = {
  USD: 2,
  EUR: 2,
  GBP: 2,
  NGN: 2,
  CAD: 2,
  AUD: 2,
  JPY: 0,
};

export interface FormatAmountOptions {
  /** Maximum fractional digits when `maxDecimals` is not supplied. */
  decimals?: number;
  /** Minimum fractional digits kept (defaults to 0). */
  minDecimals?: number;
  /** Maximum fractional digits kept (defaults to `decimals` or 7). */
  maxDecimals?: number;
  /** BCP 47 locale used for group/decimal separators. */
  locale?: string;
  /** Rounding mode used for the final display precision. */
  roundingMode?: BigNumber.RoundingMode;
  /** Group thousands with the locale separator (defaults to true). */
  useGrouping?: boolean;
  /** Returned for null, undefined, blank or non-finite inputs. */
  fallback?: string;
}

export interface CryptoFormatOptions extends Omit<FormatAmountOptions, 'decimals'> {
  /** Asset code used to look up decimal places (e.g. XLM, USDC). */
  asset?: string;
  /** Explicit override for the asset's decimal places. */
  decimals?: number;
}

export interface FiatFormatOptions extends Omit<FormatAmountOptions, 'decimals'> {
  /** Fiat currency used to look up minor-unit precision (e.g. USD, JPY). */
  currency?: string;
  /** Explicit override for the currency's decimal places. */
  decimals?: number;
  /** Prefix the result with a currency symbol (e.g. `$`). */
  showSymbol?: boolean;
}

const separatorCache = new Map<string, { group: string; decimal: string }>();

const getSeparators = (locale: string): { group: string; decimal: string } => {
  const cached = separatorCache.get(locale);
  if (cached) return cached;

  let separators = { group: ',', decimal: '.' };
  try {
    const parts = new Intl.NumberFormat(locale).formatToParts(12345.6);
    const group = parts.find((part) => part.type === 'group')?.value;
    const decimal = parts.find((part) => part.type === 'decimal')?.value;
    separators = {
      group: group ?? ',',
      decimal: decimal ?? '.',
    };
  } catch {
    // Unknown locale: fall back to en-US separators.
  }

  separatorCache.set(locale, separators);
  return separators;
};

const toSafeDecimalPlaces = (value: number | undefined, fallback: number): number => {
  if (value === undefined || !Number.isFinite(value)) return fallback;
  return Math.max(0, Math.floor(value));
};

export const getAssetDecimals = (asset?: string | null): number => {
  if (!asset) return DEFAULT_CRYPTO_DECIMALS;
  return ASSET_DECIMALS[asset] ?? ASSET_DECIMALS[asset.toUpperCase()] ?? DEFAULT_CRYPTO_DECIMALS;
};

export const getFiatDecimals = (currency?: string | null): number => {
  if (!currency) return DEFAULT_FIAT_DECIMALS;
  return FIAT_DECIMALS[currency] ?? FIAT_DECIMALS[currency.toUpperCase()] ?? DEFAULT_FIAT_DECIMALS;
};

const toBigNumber = (value: AmountInput): BigNumber | null => {
  if (value === null || value === undefined) return null;
  if (typeof value === 'string' && value.trim() === '') return null;
  try {
    const bn = value instanceof BigNumber ? value : new BigNumber(value);
    return bn.isFinite() ? bn : null;
  } catch {
    return null;
  }
};

/**
 * Format a decimal amount with fixed-point output, locale separators and
 * rounded fractional digits.
 *
 * Trailing zeros are trimmed down to `minDecimals`, so callers can request
 * fixed precision (min === max) or clean crypto output (min 0, max asset dp).
 */
export const formatAmount = (value: AmountInput, options: FormatAmountOptions = {}): string => {
  const fallback = options.fallback ?? '0';
  const bn = toBigNumber(value);
  if (!bn) return fallback;

  const maxDecimals = toSafeDecimalPlaces(
    options.maxDecimals ?? options.decimals,
    DEFAULT_CRYPTO_DECIMALS,
  );
  const minDecimals = Math.min(
    maxDecimals,
    toSafeDecimalPlaces(options.minDecimals, 0),
  );
  const roundingMode = options.roundingMode ?? BigNumber.ROUND_HALF_UP;

  const rounded = bn.dp(maxDecimals, roundingMode);
  // `toFixed(dp)` always returns plain decimal notation (never 1e-7 / 1e+21).
  const fixed = new BigNumber(rounded.toFixed(maxDecimals)).toFixed(maxDecimals);
  const negative = fixed.startsWith('-');
  const unsigned = negative ? fixed.slice(1) : fixed;
  const [integerPart, rawFraction = ''] = unsigned.split('.');

  let fraction = rawFraction;
  while (fraction.length > minDecimals && fraction.endsWith('0')) {
    fraction = fraction.slice(0, -1);
  }

  // Avoid rendering "-0.00" when a tiny negative value rounds to zero.
  const isZero = !/[1-9]/.test(integerPart + fraction);
  const sign = negative && !isZero ? '-' : '';

  const locale = options.locale ?? DEFAULT_LOCALE;
  const useGrouping = options.useGrouping ?? true;
  const { group, decimal } = getSeparators(locale);
  const groupedInteger = useGrouping
    ? integerPart.replace(/\B(?=(\d{3})+(?!\d))/g, group)
    : integerPart;

  return `${sign}${groupedInteger}${fraction.length > 0 ? `${decimal}${fraction}` : ''}`;
};

/** Format an asset amount using that asset's configured display precision. */
export const formatCryptoAmount = (
  value: AmountInput,
  options: CryptoFormatOptions = {},
): string => {
  const { asset, decimals, ...rest } = options;
  const resolvedDecimals = toSafeDecimalPlaces(
    decimals ?? getAssetDecimals(asset),
    DEFAULT_CRYPTO_DECIMALS,
  );
  return formatAmount(value, {
    ...rest,
    maxDecimals: rest.maxDecimals ?? resolvedDecimals,
  });
};

/** Format a fiat amount with currency-specific precision and locale grouping. */
export const formatFiatAmount = (
  value: AmountInput,
  options: FiatFormatOptions = {},
): string => {
  const { currency = 'USD', decimals, showSymbol = false, ...rest } = options;
  const resolvedDecimals = toSafeDecimalPlaces(
    decimals ?? getFiatDecimals(currency),
    DEFAULT_FIAT_DECIMALS,
  );
  const formatted = formatAmount(value, {
    ...rest,
    minDecimals: rest.minDecimals ?? resolvedDecimals,
    maxDecimals: rest.maxDecimals ?? resolvedDecimals,
  });
  if (!showSymbol) return formatted;
  const normalizedCurrency = currency.toUpperCase();
  if (normalizedCurrency === 'USD') {
    return formatted.startsWith('-') ? `-$${formatted.slice(1)}` : `$${formatted}`;
  }
  return `${formatted} ${normalizedCurrency}`;
};

/** Compact fiat display for chart axes (K/M/B), still backed by BigNumber. */
export const formatCompactFiatAmount = (
  value: AmountInput,
  options: FiatFormatOptions = {},
): string => {
  const currency = (options.currency ?? 'USD').toUpperCase();
  const prefix = currency === 'USD' ? '$' : '';
  const suffix = currency === 'USD' ? '' : ` ${currency}`;
  const bn = toBigNumber(value);
  if (!bn) {
    const zero = formatFiatAmount(0, { ...options, showSymbol: false });
    return `${prefix}${zero}${suffix}`;
  }

  const abs = bn.abs();
  let scaled = bn;
  let unit = '';
  let decimals = getFiatDecimals(currency);

  if (abs.gte(1_000_000_000)) {
    scaled = bn.dividedBy(1_000_000_000);
    unit = 'B';
    decimals = 1;
  } else if (abs.gte(1_000_000)) {
    scaled = bn.dividedBy(1_000_000);
    unit = 'M';
    decimals = 1;
  } else if (abs.gte(1_000)) {
    scaled = bn.dividedBy(1_000);
    unit = 'K';
    decimals = 0;
  }

  const formatted = formatAmount(scaled, {
    locale: options.locale,
    minDecimals: options.minDecimals ?? (unit ? 0 : decimals),
    maxDecimals: options.maxDecimals ?? decimals,
    roundingMode: options.roundingMode,
    useGrouping: options.useGrouping,
    fallback: options.fallback,
  });

  const negative = formatted.startsWith('-');
  const unsigned = negative ? formatted.slice(1) : formatted;
  return `${negative ? '-' : ''}${prefix}${unsigned}${unit}${suffix}`;
};
