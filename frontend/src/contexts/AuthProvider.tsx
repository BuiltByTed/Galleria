import {
  useCallback, useEffect, useMemo, useRef, useState,
  type ReactNode,
} from 'react';
import type { AuthStatus } from '../components/AdminPortal/types';
import { API_URL } from '../config';
import { fetchWithRateLimitCheck } from '../utils/fetchWrapper';
import { error as logError } from '../utils/logger';
import { AuthContext } from './AuthContext';

const guest: AuthStatus = { authenticated: false };

export function AuthProvider({ children }: { children: ReactNode }) {
  const [status, setStatus] = useState<AuthStatus | null>(null);
  const pending = useRef<AbortController | null>(null);
  const channel = useRef<BroadcastChannel | null>(null);

  const checkAuth = useCallback(async (): Promise<AuthStatus> => {
    // A status response from before a login or logout must not restore the old user.
    pending.current?.abort();
    const request = new AbortController();
    pending.current = request;
    try {
      const res = await fetchWithRateLimitCheck(`${API_URL}/api/auth/status`, {
        cache: 'no-store',
        signal: request.signal,
      });
      if (!res.ok) throw new Error(`Auth status returned ${res.status}`);
      const data: AuthStatus = await res.json();
      if (request.signal.aborted) return guest;
      const next = data.authenticated === true && data.user
        ? data
        : { authenticated: false, availableAuthMethods: data.availableAuthMethods };
      setStatus(next);
      return next;
    } catch (err) {
      if (!request.signal.aborted) {
        logError('Auth check failed:', err);
        setStatus(guest);
      }
      return guest;
    }
  }, []);

  const clearSession = useCallback(() => {
    pending.current?.abort();
    setStatus(guest);
    window.dispatchEvent(new Event('user-logged-out'));
    // Fetch the login methods available after ending the session.
    void checkAuth();
  }, [checkAuth]);

  const logout = useCallback(async () => {
    const response = await fetchWithRateLimitCheck(`${API_URL}/api/auth/logout`, {
      method: 'POST',
    });
    if (!response.ok || (await response.json()).success !== true) {
      throw new Error('Server did not confirm logout');
    }
    clearSession();
    channel.current?.postMessage('logout');
  }, [clearSession]);

  useEffect(() => {
    void checkAuth();
    // A sign-out must also hide private views in other open tabs.
    try {
      if (typeof window.BroadcastChannel === 'function') {
        channel.current = new window.BroadcastChannel('galleria-session');
        channel.current.onmessage = event => {
          if (event.data === 'logout') clearSession();
        };
      }
    } catch {
      // Browsers with restricted storage can block cross-tab messaging.
    }
    const restored = (event: PageTransitionEvent) => {
      if (event.persisted) void checkAuth();
    };
    window.addEventListener('pageshow', restored);
    return () => {
      pending.current?.abort();
      channel.current?.close();
      channel.current = null;
      window.removeEventListener('pageshow', restored);
    };
  }, [checkAuth, clearSession]);

  const value = useMemo(() => ({
    isAuthenticated: status?.authenticated ?? false,
    isLoading: status === null,
    user: status?.user ?? null,
    availableAuthMethods: status?.availableAuthMethods,
    checkAuth,
    logout,
  }), [status, checkAuth, logout]);

  return <AuthContext.Provider value={value}>{children}</AuthContext.Provider>;
}
