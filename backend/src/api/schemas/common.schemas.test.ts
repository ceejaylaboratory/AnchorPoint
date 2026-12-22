import { assetCode, decimalAmount, decimalAmountOrNumber, resourceId, stellarPublicKey, webUrl } from './common.schemas';

const accepts = (schema: { safeParse: (value: unknown) => { success: boolean } }, value: unknown) =>
  schema.safeParse(value).success;

describe('decimalAmount', () => {
  it.each(['1', '0.0000001', '10.50', '922337203685.4775807'])('accepts %s', (value) => {
    expect(accepts(decimalAmount(), value)).toBe(true);
  });

  it.each([
    '', '0', '0.0', '-1', '+1', '1e3', '0x10', '1,000', ' 1', '.5', '1.', 'NaN', 'Infinity',
    '0.00000001', '922337203685.4775808', '9'.repeat(500), 1, null, ['1'], { gt: 0 },
  ])('rejects %p', (value) => {
    expect(accepts(decimalAmount(), value)).toBe(false);
  });

  it('accepts zero only when allowed', () => {
    expect(accepts(decimalAmount('amount', { allowZero: true }), '0')).toBe(true);
  });

  it('converts JSON numbers without exponents or precision artefacts', () => {
    expect(decimalAmountOrNumber().parse(100.5)).toBe('100.5');
    expect(decimalAmountOrNumber().parse(1e-7)).toBe('0.0000001');
    expect(accepts(decimalAmountOrNumber(), Number.NaN)).toBe(false);
  });
});

describe('identifiers', () => {
  it('checks the checksum of Stellar keys', () => {
    const key = 'GCM5WPR4DDR24FSAX5LIEM4J7AI3KOWJYANSXEPKYXCSZOTAYXE75AFN';
    expect(accepts(stellarPublicKey(), key)).toBe(true);
    expect(accepts(stellarPublicKey(), `${key.slice(0, -1)}A`)).toBe(false);
  });

  it('bounds asset codes to 12 alphanumeric characters', () => {
    expect(accepts(assetCode(), 'A'.repeat(12))).toBe(true);
    expect(accepts(assetCode(), 'A'.repeat(13))).toBe(false);
    expect(accepts(assetCode(), 'US-D')).toBe(false);
  });

  it('refuses path traversal in ids and script URLs', () => {
    expect(accepts(resourceId(), '../secret')).toBe(false);
    expect(accepts(webUrl('url'), 'javascript:alert(1)')).toBe(false);
  });
});
