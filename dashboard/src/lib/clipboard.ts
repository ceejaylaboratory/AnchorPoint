/**
 * Clipboard and address-display helpers shared by every copy affordance.
 *
 * The dashboard shows long Stellar identifiers, so the truncation rule lives
 * here instead of being re-implemented per component. The secret guard exists
 * because the same components are used for public keys: a value that looks like
 * key material must never reach the system clipboard, where other apps (and
 * clipboard-sync services) can read it.
 */

/** Leading characters kept when shortening an identifier. */
export const ADDRESS_HEAD = 8;

/** Trailing characters kept when shortening an identifier. */
export const ADDRESS_TAIL = 8;

/** Values at or below this length are shown in full. */
export const TRUNCATE_MIN_LENGTH = 16;

const SECRET_PATTERNS: RegExp[] = [
  // Stellar secret seed (StrKey "S..." form). Public keys start with "G" and are
  // 56 characters, so they never match.
  /^S[A-Z2-7]{30,55}$/,
  // Bearer tokens / JWTs.
  /^eyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/,
  // PEM-encoded private keys.
  /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----/,
  // Commonly labelled secret payloads.
  /^(secret|private[_-]?key|mnemonic|seed)\s*[:=]/i,
];

// A bare 64-character hex string is deliberately NOT treated as a secret: that
// is the shape of a transaction hash, which the dashboard copies on purpose.

/**
 * Shortens an address or hash to `leading...trailing` so the distinguishing
 * prefix and suffix stay visible while the full value remains available (for a
 * tooltip or the copy action).
 */
export function truncateAddress(
  value: string,
  head: number = ADDRESS_HEAD,
  tail: number = ADDRESS_TAIL,
): string {
  if (!value) return '';
  if (value.length <= TRUNCATE_MIN_LENGTH) return value;
  if (value.length <= head + tail) return value;
  return `${value.slice(0, head)}...${value.slice(value.length - tail)}`;
}

/** True when the value resembles key material or a token rather than a public identifier. */
export function looksLikeSecret(value: string): boolean {
  if (!value) return false;
  return SECRET_PATTERNS.some((pattern) => pattern.test(value.trim()));
}

/**
 * Writes a public value to the clipboard and reports whether it succeeded.
 * Secret-looking values are refused without being logged or thrown.
 */
export async function copyToClipboard(value: string): Promise<boolean> {
  if (!value || looksLikeSecret(value)) return false;
  try {
    if (!navigator.clipboard) return false;
    await navigator.clipboard.writeText(value);
    return true;
  } catch {
    return false;
  }
}
