import { useSessionStore } from '../store/sessionStore';

export class ApiError extends Error {
  status: number;
  body: unknown;
  constructor(message: string, status: number, body: unknown) {
    super(message);
    this.name = 'ApiError';
    this.status = status;
    this.body = body;
  }
}

export async function apiFetch(input: string, init: RequestInit = {}) {
  const { session, clearSession } = useSessionStore.getState();
  const headers = new Headers(init.headers || {});
  if (session?.token && session.expiresAt > Date.now()) {
    headers.set('Authorization', `Bearer ${session.token}`);
  }
  if (!headers.has('Content-Type') && init.body && !(init.body instanceof FormData)) {
    headers.set('Content-Type', 'application/json');
  }

  const res = await fetch(input, { ...init, headers });
  if (res.status === 401) {
    clearSession();
    // signal auth flow; callers may also handle
    if (typeof window !== 'undefined') {
      window.dispatchEvent(new CustomEvent('anchorpoint:auth-expired'));
    }
  }
  return res;
}
