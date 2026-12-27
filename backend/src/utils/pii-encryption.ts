import { cryptoService } from '../services/crypto.service';

/** `<iv>|<ciphertext>:<tag>` — the layout written by the SEP-12 controller. */
const PACKED_PAYLOAD = /^([0-9a-f]{32})\|([0-9a-f]+:[0-9a-f]{32})$/i;

/** Encrypts a single PII value for storage in one database column. */
export function encryptPii(plaintext: string): string {
  return cryptoService.encryptPii(plaintext);
}

/**
 * Decrypts a stored PII value. Accepts every layout found in the database:
 * self-contained payloads, the SEP-12 packed layout, and rows written before
 * encryption was introduced (returned as-is).
 */
export function decryptPii(stored: string): string {
  const packed = PACKED_PAYLOAD.exec(stored);
  if (packed) {
    return cryptoService.decrypt(packed[2], packed[1]);
  }
  return cryptoService.isEncrypted(stored) ? cryptoService.decryptPii(stored) : stored;
}
