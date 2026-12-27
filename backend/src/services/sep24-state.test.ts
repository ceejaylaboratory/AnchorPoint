import { assertSep24Transition, isTerminalSep24Status } from './sep24-state';

describe('SEP-24 state machine', () => {
  it.each([
    ['incomplete', 'pending_user_transfer_start'],
    ['pending_user_transfer_start', 'pending_anchor'],
    ['PENDING_ANCHOR', 'pending_stellar'],
    ['pending_stellar', 'completed'],
    ['PENDING', 'completed'], // written by SEP-6
  ])('allows %s -> %s', (from, to) => {
    expect(() => assertSep24Transition(from, to)).not.toThrow();
  });

  it.each([
    ['incomplete', 'completed'],
    ['incomplete', 'refunded'],
    ['pending_stellar', 'incomplete'],
    ['pending_stellar', 'pending_user_transfer_start'],
    ['completed', 'pending_anchor'],
    ['expired', 'completed'],
    ['unheard_of', 'completed'],
  ])('rejects %s -> %s', (from, to) => {
    expect(() => assertSep24Transition(from, to)).toThrow(
      expect.objectContaining({ statusCode: 409, code: 'INVALID_STATUS_TRANSITION' }),
    );
  });

  it('knows which statuses are final', () => {
    expect(isTerminalSep24Status('COMPLETED')).toBe(true);
    expect(isTerminalSep24Status('FAILED')).toBe(true);
    expect(isTerminalSep24Status('pending_user')).toBe(false);
    expect(isTerminalSep24Status('unheard_of')).toBe(false);
  });
});
