import { type ReactNode, useEffect } from 'react';
import { isSessionValid, useSessionStore } from '../../store/sessionStore';

type Props = {
  children: ReactNode;
  fallback?: ReactNode;
  onUnauthenticated?: () => void;
};

export default function AuthGuard({ children, fallback = null, onUnauthenticated }: Props) {
  const session = useSessionStore((s) => s.session);
  const clearSession = useSessionStore((s) => s.clearSession);
  const ok = isSessionValid(session);

  useEffect(() => {
    if (!ok) {
      if (session) clearSession();
      onUnauthenticated?.();
    }
  }, [ok, session, clearSession, onUnauthenticated]);

  if (!ok) return <>{fallback}</>;
  return <>{children}</>;
}
