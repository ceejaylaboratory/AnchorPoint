import { create } from 'zustand';
import { persist, createJSONStorage } from 'zustand/middleware';
import { createSecureStorage } from './storage';

export type AuthSession = {
  token: string;
  expiresAt: number; // epoch ms
  email?: string;
};

type SessionState = {
  session: AuthSession | null;
  setSession: (session: AuthSession) => void;
  clearSession: () => void;
  isExpired: () => boolean;
};

export const useSessionStore = create<SessionState>()(
  persist(
    (set, get) => ({
      session: null,
      setSession: (session) => set({ session }),
      clearSession: () => set({ session: null }),
      isExpired: () => {
        const s = get().session;
        return !s || (typeof s.expiresAt === 'number' && s.expiresAt <= Date.now());
      },
    }),
    {
      name: 'dashboard-session',
      storage: createJSONStorage(() => createSecureStorage('session')),
      partialize: (state) => ({ session: state.session }),
    }
  )
);

export function isSessionValid(session: AuthSession | null | undefined): boolean {
  return !!session && typeof session.token === 'string' && session.token.length > 0 && session.expiresAt > Date.now();
}
