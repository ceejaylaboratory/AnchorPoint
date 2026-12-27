import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { MotionGlobalConfig } from 'framer-motion';
import { SessionTimeoutModal, JWT_WARNING_SECONDS, decodeJwtExpiry } from './SessionTimeoutModal';
import { WalletManager } from '../../lib/wallet';

MotionGlobalConfig.skipAnimations = true;

const base64Url = (value: string) =>
  btoa(value).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');

const makeToken = (exp: number) => `${base64Url(JSON.stringify({ alg: 'none' }))}.${base64Url(JSON.stringify({ exp }))}.sig`;

const jsonResponse = (body: unknown, ok = true) =>
  ({ ok, json: async () => body }) as Response;

describe('decodeJwtExpiry', () => {
  it('decodes standard and base64url payloads', () => {
    expect(decodeJwtExpiry(makeToken(1_900_000_000))).toBe(1_900_000_000);
    // Payload containing characters that differ between base64 and base64url.
    const payload = base64Url(JSON.stringify({ exp: 1_900_000_000, note: '???>>>' }));
    expect(decodeJwtExpiry(`header.${payload}.sig`)).toBe(1_900_000_000);
  });

  it('returns null for malformed tokens', () => {
    expect(decodeJwtExpiry('not-a-jwt')).toBeNull();
    expect(decodeJwtExpiry('a.!!!.c')).toBeNull();
  });
});

describe('SessionTimeoutModal', () => {
  const nowSeconds = 1_800_000_000;
  const fetchMock = vi.fn();

  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(nowSeconds * 1000);
    localStorage.clear();
    sessionStorage.clear();
    fetchMock.mockReset();
    vi.stubGlobal('fetch', fetchMock);
    vi.spyOn(console, 'error').mockImplementation(() => {});
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it('shows a warning with a countdown when the token is close to expiry', async () => {
    localStorage.setItem('authToken', makeToken(nowSeconds + 75));
    render(<SessionTimeoutModal />);

    expect(await screen.findByRole('dialog', { name: /session expiring soon/i })).toBeInTheDocument();
    expect(screen.getByText(/01:15/)).toBeInTheDocument();

    await act(async () => {
      vi.advanceTimersByTime(2000);
    });
    expect(screen.getByText(/01:13/)).toBeInTheDocument();
  });

  it('shows the expired state and re-authenticates through a SEP-10 challenge', async () => {
    localStorage.setItem('authToken', makeToken(nowSeconds - 10));
    const signSpy = vi
      .spyOn(WalletManager.getInstance(), 'signTransactionGuarded')
      .mockResolvedValue('signed-challenge-xdr');
    const onReauthStart = vi.fn();
    const onReauthenticated = vi.fn();

    fetchMock
      .mockResolvedValueOnce(
        jsonResponse({
          transaction: 'challenge-xdr',
          network_passphrase: 'Test SDF Network ; September 2015',
        }),
      )
      .mockResolvedValueOnce(
        jsonResponse({
          token: 'fresh-token',
          access_token: 'fresh-token-alias',
          refresh_token: 'refresh-token-should-not-be-stored',
        }),
      );

    render(
      <SessionTimeoutModal
        walletId="freighter"
        publicKey="GABC123"
        onReauthStart={onReauthStart}
        onReauthenticated={onReauthenticated}
      />,
    );

    expect(await screen.findByRole('dialog', { name: /session expired/i })).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /extend session/i })).toBeNull();

    fireEvent.click(screen.getByRole('button', { name: /re-authenticate/i }));

    await waitFor(() => expect(onReauthenticated).toHaveBeenCalledTimes(1));

    expect(onReauthStart).toHaveBeenCalledTimes(1);
    expect(signSpy).toHaveBeenCalledWith('freighter', 'challenge-xdr', 'TESTNET', {
      expectedPublicKey: 'GABC123',
    });
    expect(fetchMock).toHaveBeenNthCalledWith(
      1,
      'http://localhost:3002/auth',
      expect.objectContaining({ method: 'POST', body: JSON.stringify({ account: 'GABC123' }) }),
    );
    expect(fetchMock).toHaveBeenNthCalledWith(
      2,
      'http://localhost:3002/auth/token',
      expect.objectContaining({ method: 'POST', body: JSON.stringify({ transaction: 'signed-challenge-xdr' }) }),
    );
    expect(localStorage.getItem('authToken')).toBe('fresh-token');
    expect(localStorage.getItem('refreshToken')).toBeNull();
    expect(sessionStorage.length).toBe(0);
  });

  it('offers re-authenticate from the warning phase and surfaces failures', async () => {
    localStorage.setItem('authToken', makeToken(nowSeconds + 30));
    fetchMock.mockResolvedValueOnce(jsonResponse({ error: 'unavailable' }, false));

    render(<SessionTimeoutModal walletId="freighter" publicKey="GABC123" />);

    expect(await screen.findByRole('dialog', { name: /session expiring soon/i })).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: /re-authenticate/i }));

    expect(await screen.findByRole('alert')).toHaveTextContent(/failed to request an authentication challenge/i);
    expect(localStorage.getItem('authToken')).toBe(makeToken(nowSeconds + 30));
  });

  it('asks for a wallet connection when no wallet is connected', async () => {
    localStorage.setItem('authToken', makeToken(nowSeconds + 30));
    render(<SessionTimeoutModal />);

    expect(await screen.findByRole('dialog', { name: /session expiring soon/i })).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: /re-authenticate/i }));

    expect(await screen.findByRole('alert')).toHaveTextContent(/reconnect your wallet/i);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('keeps the existing refresh extension flow in the warning phase', async () => {
    const expiringToken = makeToken(nowSeconds + JWT_WARNING_SECONDS);
    localStorage.setItem('authToken', expiringToken);
    fetchMock.mockResolvedValueOnce(jsonResponse({ token: 'extended-token' }));

    render(<SessionTimeoutModal />);
    expect(await screen.findByRole('dialog', { name: /session expiring soon/i })).toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: /extend session/i }));

    await waitFor(() => expect(localStorage.getItem('authToken')).toBe('extended-token'));
    expect(fetchMock).toHaveBeenCalledWith(
      'http://localhost:3002/auth/refresh',
      expect.objectContaining({
        method: 'POST',
        headers: expect.objectContaining({ Authorization: `Bearer ${expiringToken}` }),
      }),
    );
  });

  it('stays hidden for a valid long-lived token', async () => {
    localStorage.setItem('authToken', makeToken(nowSeconds + 3600));
    render(<SessionTimeoutModal />);

    await act(async () => {
      vi.advanceTimersByTime(1000);
    });
    expect(screen.queryByRole('dialog')).toBeNull();
  });
});
