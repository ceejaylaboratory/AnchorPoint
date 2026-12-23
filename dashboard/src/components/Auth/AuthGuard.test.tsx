import { render, screen } from '@testing-library/react';
import { describe, it, expect, beforeEach, vi } from 'vitest';
import AuthGuard from './AuthGuard';
import { useSessionStore } from '../../store/sessionStore';

describe('AuthGuard', () => {
  beforeEach(() => {
    useSessionStore.setState({ session: null });
    localStorage.clear();
  });

  it('redirects/blocks unauthenticated users', () => {
    const onUnauthenticated = vi.fn();
    render(<AuthGuard onUnauthenticated={onUnauthenticated} fallback={<div>login</div>}><div>secret</div></AuthGuard>);
    expect(screen.getByText('login')).toBeInTheDocument();
    expect(screen.queryByText('secret')).not.toBeInTheDocument();
    expect(onUnauthenticated).toHaveBeenCalled();
  });

  it('clears expired session and blocks', () => {
    useSessionStore.setState({ session: { token: 't', expiresAt: Date.now() - 1000 } });
    render(<AuthGuard fallback={<div>login</div>}><div>secret</div></AuthGuard>);
    expect(screen.getByText('login')).toBeInTheDocument();
    expect(useSessionStore.getState().session).toBeNull();
  });

  it('allows valid session', () => {
    useSessionStore.setState({ session: { token: 't', expiresAt: Date.now() + 60_000 } });
    render(<AuthGuard fallback={<div>login</div>}><div>secret</div></AuthGuard>);
    expect(screen.getByText('secret')).toBeInTheDocument();
  });
});
