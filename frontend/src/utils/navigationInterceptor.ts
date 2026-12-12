import { useEffect } from 'react';
import { useLocation } from 'react-router-dom';
import { info } from './logger';

/** Apply a pending service worker update on navigation, even with storage disabled. */
export function useServiceWorkerNavigationReload() {
  const { pathname } = useLocation();
  useEffect(() => {
    let pending = window.__pendingServiceWorkerUpdate === true;
    try {
      const stored = sessionStorage.getItem('pendingServiceWorkerUpdate') === 'true';
      // Only reload for a stored flag we managed to clear. Read-only storage
      // would otherwise turn a single update into a permanent reload loop.
      if (stored) {
        sessionStorage.removeItem('pendingServiceWorkerUpdate');
        pending = true;
      }
    } catch {
      // Registration sets the in-memory flag when storage isn't available.
    }
    if (!pending) return;
    window.__pendingServiceWorkerUpdate = false;
    info('[SW] Applying service worker update');
    window.location.reload();
  }, [pathname]);
}
