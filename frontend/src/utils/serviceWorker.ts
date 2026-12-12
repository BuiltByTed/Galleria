import { info, error as logError } from './logger';

const scriptUrl = '/sw.js';
const legacyCacheName = /^photo-site-v\d+$/;

async function unregisterOwnedWorker() {
  const registration = await navigator.serviceWorker.getRegistration('/');
  const worker = registration?.active || registration?.installing || registration?.waiting;
  if (registration && worker?.scriptURL === new URL(scriptUrl, location.origin).href) {
    await registration.unregister();
  }
  if ('caches' in window) {
    const names = await caches.keys();
    await Promise.all(names.filter(name => legacyCacheName.test(name)).map(name => caches.delete(name)));
  }
}

export function unregisterServiceWorker() {
  if ('serviceWorker' in navigator) {
    unregisterOwnedWorker().catch(err => logError('[SW] Failed to unregister service worker', err));
  }
}

export function registerServiceWorker() {
  if (!('serviceWorker' in navigator)) return;
  if (import.meta.env.DEV) {
    unregisterServiceWorker();
    return;
  }

  const register = async () => {
    try {
      const registration = await navigator.serviceWorker.register(scriptUrl, { updateViaCache: 'none' });
      info('[SW] Service worker registered', registration.scope);
      const watchUpdate = () => {
        const worker = registration.installing;
        if (!worker || !navigator.serviceWorker.controller) return;
        worker.addEventListener('statechange', () => {
          if (worker.state !== 'installed') return;
          window.__pendingServiceWorkerUpdate = true;
          try {
            sessionStorage.setItem('pendingServiceWorkerUpdate', 'true');
          } catch {
            // Session storage may be disabled. The in-memory flag is sufficient.
          }
        });
      };
      registration.addEventListener('updatefound', watchUpdate);
      watchUpdate();
      window.setInterval(() => {
        registration.update().catch(err => logError('[SW] Update check failed', err));
      }, 60 * 60 * 1000);
    } catch (err) {
      logError('[SW] Service worker registration failed', err);
    }
  };

  if (document.readyState === 'complete') void register();
  else window.addEventListener('load', register, { once: true });
}

export function clearServiceWorkerCache() {
  if ('serviceWorker' in navigator) {
    navigator.serviceWorker.controller?.postMessage({ type: 'CLEAR_CACHE' });
  }
}
