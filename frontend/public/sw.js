// Never store media or authorization-bearing URLs in Cache Storage. Access
// can change at any time, including without a redeploy or browser restart.
async function clearLegacyCaches() {
  const names = await caches.keys();
  await Promise.all(names.filter(name => /^photo-site-v\d+$/.test(name)).map(name => caches.delete(name)));
}

self.addEventListener('install', event => {
  // No precache: a fresh setup may not have uploaded an avatar yet.
  event.waitUntil(self.skipWaiting());
});

self.addEventListener('activate', event => {
  event.waitUntil(clearLegacyCaches().then(() => self.clients.claim()));
});

self.addEventListener('fetch', event => {
  const { request } = event;
  if (request.method !== 'GET' || !/^https?:/.test(request.url)) return;
  const url = new URL(request.url);
  if (url.pathname.startsWith('/optimized/')) {
    // Older versions gave these files long HTTP freshness lifetimes, too.
    // Revalidate even an existing browser-cache entry against current access.
    event.respondWith(fetch(request, { cache: 'no-cache' }));
  }
});

self.addEventListener('message', event => {
  if (event.data?.type === 'SKIP_WAITING') event.waitUntil(self.skipWaiting());
  if (event.data?.type === 'CLEAR_CACHE') {
    event.waitUntil(clearLegacyCaches().then(async () => {
      for (const client of await self.clients.matchAll()) client.postMessage({ type: 'CACHE_CLEARED' });
    }));
  }
});

self.addEventListener('push', event => {
  let data = {};
  if (event.data) {
    try {
      data = event.data.json() || {};
    } catch {
      data = { body: event.data.text() };
    }
  }
  event.waitUntil(self.registration.showNotification(data.title || 'Notification', {
    body: data.body || 'You have a new notification',
    icon: data.icon || '/icon-192.png',
    badge: data.badge || '/icon-192.png',
    tag: data.tag,
    requireInteraction: data.requireInteraction || false,
    data: data.data || {},
    vibrate: [200, 100, 200],
    actions: data.actions || [],
  }));
});

self.addEventListener('notificationclick', event => {
  event.notification.close();
  const data = event.notification.data;
  let target = '/admin';
  if (data?.type === 'photo-download' && data.album && data.filename) {
    target = `/album/${encodeURIComponent(data.album)}?photo=${encodeURIComponent(data.filename)}`;
  }

  // Do not navigate a different open page away from a form or upload.
  event.waitUntil((async () => {
    const url = new URL(target, self.location.origin).href;
    const windows = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
    const existing = windows.find(client => client.url === url);
    if (existing) return existing.focus();
    return self.clients.openWindow(url);
  })());
});

self.addEventListener('pushsubscriptionchange', event => {
  event.waitUntil((async () => {
    let subscription = event.newSubscription;
    if (!subscription) {
      const key = event.oldSubscription?.options?.applicationServerKey;
      if (!key) return;
      subscription = await self.registration.pushManager.subscribe({
        userVisibleOnly: true,
        applicationServerKey: key,
      });
    }
    const result = await fetch('/api/push-notifications/subscribe', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ subscription }),
    });
    if (!result.ok) throw new Error('Could not save renewed subscription');
  })());
});
