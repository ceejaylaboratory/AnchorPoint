import { AppError } from '../api/middleware/error.middleware';

/**
 * SEP-24 transaction state machine.
 *
 * Statuses are lower case here, as in the SEP. The database stores them in
 * upper case, so convert with `normalizeSep24Status` before comparing.
 */
const FAILURES = ['expired', 'error', 'no_market', 'too_small', 'too_large'] as const;

/** Statuses reached once the user has finished the interactive flow. */
const PROCESSING = [
  'pending_user_transfer_complete',
  'pending_external',
  'pending_anchor',
  'pending_stellar',
  'pending_trust',
  'pending_user',
  'on_hold',
] as const;

const AFTER_START: readonly string[] = [...PROCESSING, 'completed', 'refunded', ...FAILURES];

const TRANSITIONS: Record<string, readonly string[]> = {
  // Nothing has been transferred yet, so this can neither complete nor be refunded.
  incomplete: [
    'pending_user_transfer_start',
    'pending_anchor',
    'pending_external',
    'pending_trust',
    'pending_user',
    'on_hold',
    ...FAILURES,
  ],
  pending_user_transfer_start: AFTER_START,
  // Waiting on KYC or on the user may still precede the transfer.
  pending_anchor: ['pending_user_transfer_start', ...AFTER_START],
  pending_user: ['pending_user_transfer_start', ...AFTER_START],
  on_hold: ['pending_user_transfer_start', ...AFTER_START],
  pending_user_transfer_complete: AFTER_START,
  pending_external: AFTER_START,
  pending_stellar: AFTER_START,
  pending_trust: AFTER_START,
  completed: [],
  refunded: [],
  expired: [],
  error: [],
  no_market: [],
  too_small: [],
  too_large: [],
};

/** Statuses written by the SEP-6 endpoints, which share the Transaction table. */
const LEGACY_ALIASES: Record<string, string> = {
  pending: 'pending_user',
  failed: 'error',
};

export function normalizeSep24Status(status: string): string {
  const value = status.toLowerCase();
  return LEGACY_ALIASES[value] ?? value;
}

export function isTerminalSep24Status(status: string): boolean {
  return TRANSITIONS[normalizeSep24Status(status)]?.length === 0;
}

/** Throws a 409 `INVALID_STATUS_TRANSITION` when `from` may not move to `to`. */
export function assertSep24Transition(from: string, to: string): void {
  const current = normalizeSep24Status(from);
  const next = normalizeSep24Status(to);
  const allowed = TRANSITIONS[current] ?? [];
  if (!allowed.includes(next)) {
    throw new AppError(
      `Transaction cannot move from ${current} to ${next}`,
      409,
      'INVALID_STATUS_TRANSITION',
      { current_status: current, requested_status: next, allowed_statuses: [...allowed] },
    );
  }
}
