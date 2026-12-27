import { WebhookDedupeStore } from './webhook-dedupe.service';

describe('WebhookDedupeStore (#1758)', () => {
  it('accepts the first delivery and rejects duplicate delivery within TTL', () => {
    const store = new WebhookDedupeStore(60_000);
    expect(store.recordIfNew('evt_123', 60_000, 1_000)).toBe(true);
    expect(store.recordIfNew('evt_123', 60_000, 2_000)).toBe(false);
  });

  it('allows reprocessing once the TTL has expired', () => {
    const store = new WebhookDedupeStore(1_000);
    expect(store.recordIfNew('evt_123', 1_000, 1_000)).toBe(true);
    expect(store.recordIfNew('evt_123', 1_000, 2_500)).toBe(true);
  });
});
