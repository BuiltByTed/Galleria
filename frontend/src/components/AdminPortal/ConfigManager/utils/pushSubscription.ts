// The same-origin proxy avoids cross-origin restrictions in installed PWAs.
export async function notificationsRequest(path: string, body?: object, signal?: AbortSignal) {
  const response = await fetch(`/notifications/${path}`, {
    method: body ? 'POST' : 'GET',
    ...(body ? {
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    } : {}),
    credentials: 'include',
    cache: 'no-store',
    signal,
  });
  if (!response.ok) throw new Error('Notification request failed');
  const data = await response.json();
  if (data.success === false) throw new Error('Notification request failed');
  return data;
}

async function getPushManager() {
  // A disabled service worker leaves .ready pending indefinitely.
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const registration = await Promise.race([
      navigator.serviceWorker.ready,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error('Service worker unavailable')), 5000);
      }),
    ]);
    return registration.pushManager;
  } finally {
    clearTimeout(timer);
  }
}

function decodeKey(key: string) {
  const encoded = key.replace(/-/g, '+').replace(/_/g, '/');
  return Uint8Array.from(atob(encoded), char => char.charCodeAt(0));
}

function keyMatches(subscription: PushSubscription, publicKey: Uint8Array) {
  const existingKey = subscription.options?.applicationServerKey;
  if (!existingKey || existingKey.byteLength !== publicKey.length) return false;
  const existing = new Uint8Array(existingKey);
  return existing.every((byte, index) => byte === publicKey[index]);
}

async function belongsToAccount(subscription: PushSubscription, signal?: AbortSignal) {
  const { subscriptions } = await notificationsRequest('subscriptions', undefined, signal);
  return Array.isArray(subscriptions) && subscriptions.includes(subscription.endpoint);
}

export async function readPushStatus(signal?: AbortSignal) {
  const { enabled, vapidPublicKey } = await notificationsRequest('config', undefined, signal);
  if (!enabled) return null;
  if (!vapidPublicKey) throw new Error('Push unavailable');
  if (Notification.permission !== 'granted') return false;
  const manager = await getPushManager();
  const subscription = await manager.getSubscription();
  return !!subscription && keyMatches(subscription, decodeKey(vapidPublicKey)) &&
    await belongsToAccount(subscription, signal);
}

export async function subscribeToPush() {
  const { enabled, vapidPublicKey } = await notificationsRequest('config');
  if (!enabled || !vapidPublicKey) throw new Error('Push unavailable');
  const publicKey = decodeKey(vapidPublicKey);
  const manager = await getPushManager();
  let subscription = await manager.getSubscription();
  // Key rotation and account changes both leave stale browser registrations.
  if (subscription && (!keyMatches(subscription, publicKey) || !await belongsToAccount(subscription))) {
    await subscription.unsubscribe();
    subscription = null;
  }
  if (!subscription) {
    subscription = await manager.subscribe({
      userVisibleOnly: true,
      applicationServerKey: publicKey.buffer,
    });
  }
  await notificationsRequest('subscribe', { subscription: subscription.toJSON() });
}

export async function unsubscribeFromPush() {
  const manager = await getPushManager();
  const subscription = await manager.getSubscription();
  if (!subscription) return;
  // Retain the endpoint for a retry if the server cannot process the request.
  await notificationsRequest('unsubscribe', { endpoint: subscription.endpoint });
  await subscription.unsubscribe();
}
