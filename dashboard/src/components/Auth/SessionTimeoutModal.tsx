import React, { useCallback, useEffect, useMemo, useState } from 'react';
import { AlertTriangle, LogIn, RefreshCcw } from 'lucide-react';
import { Modal } from '../Modal';
import { WalletManager, WalletSigningError, toWalletSigningError } from '../../lib/wallet';

export const JWT_WARNING_SECONDS = 120;

const apiBaseUrl = (import.meta.env.VITE_API_BASE_URL as string | undefined) ?? 'http://localhost:3002';

export interface SessionTimeoutModalProps {
  /** Connected wallet id, used for SEP-10 re-authentication. */
  walletId?: string | null;
  /** Connected Stellar account, used to request a SEP-10 challenge. */
  publicKey?: string | null;
  /** Called when a re-authentication attempt starts so the host can remember the current page. */
  onReauthStart?: () => void;
  /** Called after a fresh token is stored so the host can restore the user's previous page. */
  onReauthenticated?: () => void;
}

const getAuthToken = () => localStorage.getItem('authToken');

/** Decode a JWT payload, accepting both standard and base64url encodings. */
export const decodeJwtExpiry = (token: string): number | null => {
  try {
    const payload = token.split('.')[1];
    if (!payload) return null;
    const normalized = payload.replace(/-/g, '+').replace(/_/g, '/');
    const padded = normalized.padEnd(Math.ceil(normalized.length / 4) * 4, '=');
    const decoded = JSON.parse(atob(padded));
    if (decoded && typeof decoded.exp === 'number') {
      return decoded.exp;
    }
  } catch {
    // Ignore malformed tokens; the modal stays closed.
  }
  return null;
};

const extractAccessToken = (payload: unknown): string | null => {
  if (!payload || typeof payload !== 'object') return null;
  const data = payload as { token?: unknown; access_token?: unknown };
  if (typeof data.token === 'string' && data.token.trim()) return data.token;
  if (typeof data.access_token === 'string' && data.access_token.trim()) return data.access_token;
  return null;
};

const networkLabelFromPassphrase = (passphrase: unknown): string => {
  if (typeof passphrase === 'string' && /public/i.test(passphrase)) return 'PUBLIC';
  return 'TESTNET';
};

export const SessionTimeoutModal: React.FC<SessionTimeoutModalProps> = ({
  walletId,
  publicKey,
  onReauthStart,
  onReauthenticated,
}) => {
  const [timeLeft, setTimeLeft] = useState<number | null>(null);
  const [hasExpired, setHasExpired] = useState(false);
  const [extending, setExtending] = useState(false);
  const [reauthenticating, setReauthenticating] = useState(false);
  const [error, setError] = useState('');
  const walletManager = useMemo(() => WalletManager.getInstance(), []);

  useEffect(() => {
    const updateTimeLeft = () => {
      const token = getAuthToken();
      if (!token) {
        setTimeLeft(null);
        setHasExpired(false);
        return;
      }

      const exp = decodeJwtExpiry(token);
      if (exp === null) {
        setTimeLeft(null);
        setHasExpired(false);
        return;
      }

      const remaining = Math.max(0, Math.floor(exp - Date.now() / 1000));
      setTimeLeft(remaining);
      setHasExpired(remaining <= 0);
    };

    updateTimeLeft();
    const interval = setInterval(updateTimeLeft, 1000);
    return () => clearInterval(interval);
  }, []);

  const clearSessionWarning = useCallback(() => {
    setTimeLeft(null);
    setHasExpired(false);
    setError('');
  }, []);

  const displayTime = useMemo(() => {
    if (timeLeft === null) return '00:00';
    const minutes = Math.floor(timeLeft / 60);
    const seconds = timeLeft % 60;
    return `${String(minutes).padStart(2, '0')}:${String(seconds).padStart(2, '0')}`;
  }, [timeLeft]);

  const isWarning = timeLeft !== null && timeLeft > 0 && timeLeft <= JWT_WARNING_SECONDS;
  const isExpired = hasExpired && timeLeft !== null && timeLeft <= 0;
  const isOpen = isWarning || isExpired;

  const handleExtend = async () => {
    const token = getAuthToken();
    if (!token) return;

    setExtending(true);
    setError('');

    try {
      const response = await fetch(`${apiBaseUrl}/auth/refresh`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${token}`,
          'Content-Type': 'application/json',
        },
      });

      if (!response.ok) {
        throw new Error('Failed to refresh session');
      }

      const data = await response.json();
      const nextToken = extractAccessToken(data);
      if (!nextToken) {
        throw new Error('Refresh response did not include a token');
      }

      localStorage.setItem('authToken', nextToken);
      clearSessionWarning();
    } catch (err) {
      console.error('Session extension failed:', err);
      setError('Unable to extend your session. Re-authenticate to continue.');
    } finally {
      setExtending(false);
    }
  };

  const handleReauthenticate = async () => {
    if (!walletId || !publicKey) {
      setError('Reconnect your wallet to re-authenticate.');
      return;
    }

    setReauthenticating(true);
    setError('');
    onReauthStart?.();

    try {
      const challengeResponse = await fetch(`${apiBaseUrl}/auth`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ account: publicKey }),
      });
      if (!challengeResponse.ok) {
        throw new Error('Failed to request an authentication challenge');
      }
      const challenge = await challengeResponse.json();
      const transaction = typeof challenge?.transaction === 'string' ? challenge.transaction : '';
      if (!transaction) {
        throw new Error('Authentication challenge did not include a transaction');
      }

      const signedTransaction = await walletManager.signTransactionGuarded(
        walletId,
        transaction,
        networkLabelFromPassphrase(challenge?.network_passphrase),
        { expectedPublicKey: publicKey },
      );

      const tokenResponse = await fetch(`${apiBaseUrl}/auth/token`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ transaction: signedTransaction }),
      });
      if (!tokenResponse.ok) {
        throw new Error('Failed to verify re-authentication');
      }
      const data = await tokenResponse.json();
      const nextToken = extractAccessToken(data);
      if (!nextToken) {
        throw new Error('Re-authentication response did not include a token');
      }

      // Keep the existing auth-token slot; never persist refresh tokens or form data.
      localStorage.setItem('authToken', nextToken);
      clearSessionWarning();
      onReauthenticated?.();
    } catch (err) {
      console.error('Session re-authentication failed:', err);
      const message =
        err instanceof WalletSigningError || !(err instanceof Error)
          ? toWalletSigningError(err).message
          : err.message;
      setError(message || 'Re-authentication failed. Please try again.');
    } finally {
      setReauthenticating(false);
    }
  };

  const title = isExpired ? 'Session Expired' : 'Session Expiring Soon';
  const description = isExpired
    ? 'Your session has expired. Re-authenticate to continue where you left off.'
    : `Your session will expire in ${displayTime}. Extend or re-authenticate to avoid being logged out.`;

  return (
    <Modal
      isOpen={isOpen}
      title={title}
      description={description}
      onClose={() => {}}
      closeOnBackdropClick={false}
      hideTitle={false}
      size="sm"
      icon={
        <div className="shrink-0 rounded-full bg-amber-500/10 p-3 text-amber-500">
          <AlertTriangle size={24} aria-hidden="true" />
        </div>
      }
      footer={
        <>
          {isWarning ? (
            <button
              type="button"
              onClick={handleExtend}
              disabled={extending || reauthenticating}
              className="action-button inline-flex items-center gap-2 rounded-lg border border-slate-700 px-4 py-2 text-sm font-medium text-slate-200 hover:bg-slate-800 disabled:opacity-40 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary-text"
            >
              <RefreshCcw size={16} aria-hidden="true" />
              {extending ? 'Extending…' : 'Extend Session'}
            </button>
          ) : null}
          <button
            type="button"
            onClick={handleReauthenticate}
            disabled={extending || reauthenticating}
            className="action-button inline-flex items-center gap-2 rounded-lg bg-primary px-5 py-2 text-sm font-medium text-white hover:bg-primary/80 disabled:opacity-40 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary-text"
          >
            <LogIn size={16} aria-hidden="true" />
            {reauthenticating ? 'Re-authenticating…' : 'Re-authenticate'}
          </button>
        </>
      }
    >
      <div className="space-y-3 text-sm text-slate-300">
        {isExpired ? (
          <p>Your work stays on this page while you re-authenticate. Sign in again with your wallet to resume.</p>
        ) : (
          <p>You will be logged out automatically when the timer reaches zero.</p>
        )}
        <p className="text-xs text-slate-400">
          Re-authentication signs a fresh SEP-10 challenge with your connected wallet and returns you to your current page.
          No form data or refresh tokens are stored in the browser.
        </p>
        {error ? (
          <p role="alert" className="rounded-lg border border-rose-500/30 bg-rose-500/10 px-3 py-2 text-xs text-rose-300">
            {error}
          </p>
        ) : null}
      </div>
    </Modal>
  );
};

export default SessionTimeoutModal;
