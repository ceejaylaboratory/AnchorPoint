import { REDACTED, redactForAudit, redactText } from './audit-redaction';

describe('audit redaction', () => {
  it('redacts secrets and personal data at any depth, keeping operational fields', () => {
    const result = redactForAudit({
      status: 'ACCEPTED',
      assetCode: 'USDC',
      amount: '10',
      WEBHOOK_MAX_RETRIES: 3,
      WEBHOOK_SECRET: 'whsec',
      nested: { list: [{ first_name: 'Ada', api_key: 'k', dest: '12345678' }] },
    });

    expect(result).toEqual({
      status: 'ACCEPTED',
      assetCode: 'USDC',
      amount: '10',
      WEBHOOK_MAX_RETRIES: 3,
      WEBHOOK_SECRET: REDACTED,
      nested: { list: [{ first_name: REDACTED, api_key: REDACTED, dest: REDACTED }] },
    });
  });

  it('redacts sensitive values embedded in free text', () => {
    const seed = `S${'A'.repeat(55)}`;
    const text = redactText(
      `seed ${seed} mail ada@example.com jwt eyJhbGci.eyJzdWIi.sig url postgres://root:hunter2@db:5432/x`,
    );
    for (const leak of [seed, 'ada@example.com', 'eyJhbGci', 'hunter2']) {
      expect(text).not.toContain(leak);
    }
  });

  it('keeps public keys, which identify the actor and the destination', () => {
    const key = `G${'A'.repeat(55)}`;
    expect(redactForAudit({ destination: key })).toEqual({ destination: key });
  });

  it('handles dates, bigints, null and undefined', () => {
    expect(redactForAudit({ at: new Date(0), n: BigInt(5), password: null, gone: undefined })).toEqual({
      at: '1970-01-01T00:00:00.000Z',
      n: '5',
      password: null,
    });
    expect(redactForAudit(undefined)).toBeUndefined();
  });
});
