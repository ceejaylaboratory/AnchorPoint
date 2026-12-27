/**
 * Redaction for audit entries. Audit rows are immutable, so anything sensitive
 * has to be removed before it is written: it cannot be scrubbed afterwards.
 */
export const REDACTED = '[REDACTED]';

const MAX_STRING_LENGTH = 500;
const MAX_DEPTH = 8;

const SECRET_KEYS =
  /secret|passw(or)?d|passphrase|token|jwt|api_?key|private_?key|encrypted_?key|signing_?key|^key$|mnemonic|seed|authorization|cookie|signature|xdr|backup_?codes?|otp|credential|database_?url/i;

const PII_KEYS =
  /email|phone|(first|last|full|given|family|sur|maiden)_?name|birth|^dob$|tax_?id|ssn|passport|national_?id|id_?(number|photo)|(postal|street|home|mailing)_?address|^address$|iban|(bank|account)_?number|routing|^dest(_extra)?$|(sender|receiver)_?info|extra_?fields|^documents?$/i;

const VALUE_PATTERNS: RegExp[] = [
  /\bS[A-Z2-7]{55}\b/g, // Stellar secret seed
  /\beyJ[\w-]+\.[\w-]+\.[\w-]*/g, // JWT
  /\bBearer\s+[^\s"']+/gi,
  /[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g, // email address
];
const URL_CREDENTIALS = /(\b[a-z][a-z0-9+.-]*:\/\/)[^\s/@]+@/gi;

export function redactText(text: string): string {
  // Credentials first: `user:pass@host.tld` would otherwise look like an email.
  let result = text.replace(URL_CREDENTIALS, `$1${REDACTED}@`);
  for (const pattern of VALUE_PATTERNS) {
    result = result.replace(pattern, REDACTED);
  }
  return result.length > MAX_STRING_LENGTH ? `${result.slice(0, MAX_STRING_LENGTH)}…` : result;
}

function redact(value: unknown, depth: number): unknown {
  if (typeof value === 'string') return redactText(value);
  if (value === null || typeof value !== 'object') return value;
  if (depth >= MAX_DEPTH) return REDACTED;
  if (Array.isArray(value)) return value.map((item) => redact(item, depth + 1));
  return Object.fromEntries(
    Object.entries(value).map(([key, item]) => [
      key,
      // An absent value is worth recording ("was unset"); it reveals nothing.
      item !== null && isSensitiveKey(key) ? REDACTED : redact(item, depth + 1),
    ]),
  );
}

export function isSensitiveKey(key: string): boolean {
  return SECRET_KEYS.test(key) || PII_KEYS.test(key);
}

/** Returns a JSON-safe copy with secrets and personal data replaced. */
export function redactForAudit<T>(value: T): T {
  if (value === undefined) return value;
  // Resolves Dates and Decimals through toJSON; BigInt has no JSON form.
  const plain = JSON.parse(
    JSON.stringify(value, (_key, item) => (typeof item === 'bigint' ? item.toString() : item)),
  );
  return redact(plain, 0) as T;
}
