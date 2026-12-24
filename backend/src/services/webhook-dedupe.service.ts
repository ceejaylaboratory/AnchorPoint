/**
 * In-memory TTL-backed deduplication store for webhook and queue event IDs.
 * Prevents duplicate side effects on at-least-once / replayed deliveries.
 */
export class WebhookDedupeStore {
  private readonly seen = new Map<string, number>();

  constructor(private readonly defaultTtlMs: number = 10 * 60 * 1000) {}

  /**
   * Records `key` if it has not been processed within its TTL.
   * Returns `true` for a new event, `false` for a duplicate delivery.
   */
  recordIfNew(key: string, ttlMs: number = this.defaultTtlMs, nowMs: number = Date.now()): boolean {
    const normalized = key.trim();
    if (!normalized) return true;

    const existingExpiry = this.seen.get(normalized);
    if (existingExpiry !== undefined && existingExpiry > nowMs) {
      return false;
    }

    this.seen.set(normalized, nowMs + ttlMs);
    this.pruneExpired(nowMs);
    return true;
  }

  private pruneExpired(nowMs: number): void {
    if (this.seen.size <= 1000) return;
    for (const [k, expiry] of this.seen.entries()) {
      if (expiry <= nowMs) {
        this.seen.delete(k);
      }
    }
  }
}

export const defaultWebhookDedupeStore = new WebhookDedupeStore();
