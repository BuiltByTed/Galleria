/**
 * Web Push subscriptions and delivery for authenticated managers and admins.
 */

import { ECDH, createECDH } from 'node:crypto';
import webPush from 'web-push';
import { getDatabase } from './database.js';
import { info, error as logError, warn } from './utils/logger.js';
import { getCurrentConfig } from './config.js';
import { isNotificationEnabled, type NotificationPreferences } from './notification-preferences.js';

export interface PushSubscription {
  endpoint: string;
  keys: {
    p256dh: string;
    auth: string;
  };
}

export interface NotificationPayload {
  title: string;
  body: string;
  icon?: string;
  badge?: string;
  tag?: string;
  data?: unknown;
  requireInteraction?: boolean;
}

// Only send encrypted payloads and signed VAPID tokens to browser push services.
// Validate persisted subscriptions too, since older versions accepted arbitrary URLs.
const pushProviders = [
  'fcm.googleapis.com',
  'android.googleapis.com',
  'push.services.mozilla.com',
  'push.apple.com',
  'notify.windows.com',
];

export function isValidSubscription(input: unknown): input is PushSubscription {
  const subscription = input as Partial<PushSubscription> | null;
  const endpoint = subscription?.endpoint;
  const keys = subscription?.keys;
  if (typeof endpoint !== 'string' || endpoint.length > 4096 ||
      typeof keys?.p256dh !== 'string' || !/^[\w-]{87}$/.test(keys.p256dh) ||
      typeof keys.auth !== 'string' || !/^[\w-]{22}$/.test(keys.auth)) {
    return false;
  }

  try {
    const url = new URL(endpoint);
    if (url.protocol !== 'https:' || url.username || url.password || url.port || url.hash ||
        url.pathname === '/' || url.href !== endpoint ||
        !pushProviders.some(host => url.hostname === host || url.hostname.endsWith('.' + host))) {
      return false;
    }

    const publicKey = Buffer.from(keys.p256dh, 'base64url');
    // Verify an uncompressed P-256 point, not just a 65-byte string.
    if (publicKey[0] !== 4) return false;
    ECDH.convertKey(publicKey, 'prime256v1');
    return true;
  } catch {
    return false;
  }
}

// Reloaded config objects replace the previous object, even for manual changes to
// the subject and keys. Never keep signing with a prior configuration on failure.
let configuredPush: object | undefined;
let cleanupTimer: NodeJS.Timeout | undefined;

export function initializePushNotifications(): boolean {
  const push = getCurrentConfig().pushNotifications;
  configuredPush = undefined;
  if (push?.enabled !== true) return false;
  if (!push.vapidPublicKey || !push.vapidPrivateKey) {
    warn('[PushNotifications] Generate VAPID keys in notification settings');
    return false;
  }

  try {
    const curve = createECDH('prime256v1');
    curve.setPrivateKey(Buffer.from(push.vapidPrivateKey, 'base64url'));
    if (curve.getPublicKey().toString('base64url') !== push.vapidPublicKey) {
      throw new Error('VAPID key pair does not match');
    }
    webPush.setVapidDetails(
      push.vapidSubject || 'mailto:admin@example.com',
      push.vapidPublicKey,
      push.vapidPrivateKey
    );
    configuredPush = push;
  } catch {
    // Library errors can include user-supplied configuration.
    logError('[PushNotifications] Invalid VAPID configuration');
    return false;
  }

  if (!cleanupTimer) {
    cleanupOldSubscriptions();
    cleanupTimer = setInterval(cleanupOldSubscriptions, 24 * 60 * 60 * 1000);
    cleanupTimer.unref();
  }
  return true;
}

export function getVapidPublicKey(): string | null {
  return getCurrentConfig().pushNotifications?.vapidPublicKey || null;
}

export function isPushNotificationsEnabled(): boolean {
  const push = getCurrentConfig().pushNotifications;
  return push?.enabled === true && (configuredPush === push || initializePushNotifications());
}

/**
 * Refresh a device's encryption keys only for its owner. An endpoint registered
 * by another account must be unsubscribed in the browser before it can be reused.
 */
export function saveSubscription(userId: number, subscription: PushSubscription, userAgent: string): boolean {
  if (!isPushNotificationsEnabled() || !isValidSubscription(subscription)) return false;

  const result = getDatabase().prepare(`
    INSERT INTO push_subscriptions (user_id, endpoint, p256dh, auth, user_agent, created_at, last_used_at)
    VALUES (?, ?, ?, ?, ?, datetime('now'), datetime('now'))
    ON CONFLICT(endpoint) DO UPDATE SET
      last_used_at = datetime('now'),
      user_agent = excluded.user_agent,
      p256dh = excluded.p256dh,
      auth = excluded.auth
    WHERE push_subscriptions.user_id = excluded.user_id
  `).run(userId, subscription.endpoint, subscription.keys.p256dh, subscription.keys.auth, userAgent);
  return result.changes > 0;
}

export function removeSubscription(userId: number, endpoint: string): boolean {
  const result = getDatabase().prepare(
    'DELETE FROM push_subscriptions WHERE user_id = ? AND endpoint = ?'
  ).run(userId, endpoint);
  return result.changes > 0;
}

/** Re-check privileges at delivery time, including for jobs that run after logout. */
export function getUserSubscriptions(userId: number, adminOnly = false): PushSubscription[] {
  const rows = getDatabase().prepare(`
    SELECT s.endpoint, s.p256dh, s.auth
    FROM push_subscriptions AS s JOIN users AS u ON u.id = s.user_id
    WHERE s.user_id = ? AND u.is_active = 1 AND u.status = 'active'
      AND (u.role = 'admin' OR (u.role = 'manager' AND ? = 0))
  `).all(userId, Number(adminOnly)) as { endpoint: string; p256dh: string; auth: string }[];

  return rows.map(({ endpoint, p256dh, auth }) => ({ endpoint, keys: { p256dh, auth } }));
}

/** Return the number of devices whose push service accepted this notification. */
export async function sendNotificationToUser(
  userId: number,
  payload: NotificationPayload,
  notificationType?: keyof NotificationPreferences
): Promise<number> {
  if (!isPushNotificationsEnabled() || (notificationType && !isNotificationEnabled(notificationType))) {
    return 0;
  }

  // Preference-controlled events are admin notifications. Managers may receive
  // notifications about their own processing jobs and subscription tests.
  const subscriptions = getUserSubscriptions(userId, !!notificationType);
  const notificationPayload = JSON.stringify(payload);
  const sent = await Promise.all(subscriptions.map(async subscription => {
    if (!isValidSubscription(subscription)) return false;
    try {
      await webPush.sendNotification(subscription, notificationPayload, { timeout: 10_000 });
    } catch (err) {
      // WebPushError contains the endpoint and response body, both private.
      const status = (err as { statusCode?: number })?.statusCode;
      warn('[PushNotifications] Push service rejected delivery', status);
      // Authentication errors can be temporary. Only prune permanently gone devices.
      if (status === 410 || status === 404) {
        removeSubscription(userId, subscription.endpoint);
      }
      return false;
    }

    getDatabase().prepare(`
      UPDATE push_subscriptions SET last_used_at = datetime('now')
      WHERE user_id = ? AND endpoint = ?
    `).run(userId, subscription.endpoint);
    return true;
  }));
  return sent.filter(Boolean).length;
}

/** Send a push notification to all active subscribers. */
export async function sendNotificationToAll(payload: NotificationPayload): Promise<void> {
  if (!isPushNotificationsEnabled()) return;
  try {
    const users = getDatabase().prepare(
      'SELECT DISTINCT user_id FROM push_subscriptions'
    ).all() as { user_id: number }[];
    await Promise.all(users.map(user => sendNotificationToUser(user.user_id, payload)));
  } catch (err) {
    logError('[PushNotifications] Failed to broadcast notification:', err);
  }
}

/** Remove subscriptions that have not been used in 90 days. */
export function cleanupOldSubscriptions(): number {
  try {
    const result = getDatabase().prepare(`
      DELETE FROM push_subscriptions
      WHERE datetime(last_used_at) < datetime('now', '-90 days')
    `).run();

    if (result.changes > 0) {
      info(`[PushNotifications] Cleaned up ${result.changes} old subscription(s)`);
    }
    return result.changes;
  } catch (err) {
    logError('[PushNotifications] Failed to cleanup old subscriptions:', err);
    return 0;
  }
}
