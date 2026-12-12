/**
 * Push Notifications Routes
 *
 * API endpoints for managing Web Push API subscriptions.
 * Only accessible to managers and admins (users who can run processing jobs).
 */

import express from 'express';
import webPush from 'web-push';
import fs from 'fs';
import { join } from 'path';
import { publicSiteUrl } from '../../../shared/deployment.js';
import { csrfProtection } from '../security.js';
import { requireAdmin, requireManager } from '../auth/middleware.js';
import {
  initializePushNotifications,
  isPushNotificationsEnabled,
  getVapidPublicKey,
  saveSubscription,
  removeSubscription,
  getUserSubscriptions,
  sendNotificationToUser,
  isValidSubscription
} from '../push-notifications.js';
import { DATA_DIR, getCurrentConfig, reloadConfig } from '../config.js';
import { SECRET_MASK } from '../utils/config-secrets.js';
import { writeConfig } from '../utils/write-config.js';
import { getDatabase } from '../database.js';
import { info, error } from '../utils/logger.js';
import { translateNotification } from '../i18n-backend.js';

const router = express.Router();

function vapidContact(subject: unknown, login: string): string {
  // Keep a configured contact on rotation. Local accounts can have usernames
  // instead of email addresses, so prefer the public site for those accounts.
  const fallback = 'mailto:admin@example.com';
  if (typeof subject === 'string' && subject !== fallback && /^(?:mailto:|https:\/\/)/.test(subject)) {
    try {
      return new URL(subject).href;
    } catch { /* Replace a malformed contact when regenerating keys. */ }
  }
  if (/^[^\s@]+@[^\s@]+$/.test(login)) return `mailto:${login}`;
  const site = publicSiteUrl(getCurrentConfig());
  return site.startsWith('https://') ? site : fallback;
}

/**
 * GET /api/push-notifications/config
 * Get push notification configuration (enabled status and VAPID public key)
 * Only accessible to managers and admins
 */
router.get('/config', requireManager, (req, res) => {
  const enabled = isPushNotificationsEnabled();
  const vapidPublicKey = enabled ? getVapidPublicKey() : null;

  res.set('Cache-Control', 'private, no-store').json({
    enabled,
    vapidPublicKey
  });
});

/**
 * POST /api/push-notifications/subscribe
 * Register a new push notification subscription
 * Only accessible to managers and admins
 */
router.post('/subscribe', csrfProtection, requireManager, (req, res) => {
  if (!isPushNotificationsEnabled()) {
    return res.status(503).json({
      success: false,
      message: 'Push notifications are not enabled on this server'
    });
  }

  const subscription = req.body?.subscription;

  if (!isValidSubscription(subscription)) {
    return res.status(400).json({
      success: false,
      message: 'Invalid subscription object'
    });
  }

  const userId = (req.user as any).id;
  const userAgent = req.headers['user-agent'] || 'Unknown';

  try {
    const success = saveSubscription(userId, subscription, userAgent);

    if (success) {
      res.json({
        success: true,
        message: 'Subscription saved successfully'
      });
    } else {
      res.status(409).json({
        success: false,
        message: 'Subscription already in use. Unsubscribe this device and try again.'
      });
    }
  } catch (err) {
    error('[PushNotifications] Error saving subscription:', err);
    res.status(500).json({
      success: false,
      message: 'Internal server error'
    });
  }
});

/**
 * POST /api/push-notifications/unsubscribe
 * Remove a push notification subscription
 * Only accessible to managers and admins
 */
router.post('/unsubscribe', csrfProtection, requireManager, (req, res) => {
  const endpoint = req.body?.endpoint;

  if (typeof endpoint !== 'string' || !endpoint || endpoint.length > 4096) {
    return res.status(400).json({
      success: false,
      message: 'Endpoint is required'
    });
  }

  try {
    const success = removeSubscription((req.user as any).id, endpoint);

    if (success) {
      res.json({
        success: true,
        message: 'Subscription removed successfully'
      });
    } else {
      res.status(404).json({
        success: false,
        message: 'Subscription not found'
      });
    }
  } catch (err) {
    error('[PushNotifications] Error removing subscription:', err);
    res.status(500).json({
      success: false,
      message: 'Internal server error'
    });
  }
});

/**
 * GET /api/push-notifications/subscriptions
 * Get all push subscriptions for the current user
 * Only accessible to managers and admins
 */
router.get('/subscriptions', requireManager, (req, res) => {
  try {
    const userId = (req.user as any).id;
    const subscriptions = getUserSubscriptions(userId);

    // Return just the endpoints (don't expose keys to client)
    const endpoints = subscriptions.filter(isValidSubscription).map(sub => sub.endpoint);

    res.set('Cache-Control', 'private, no-store').json({
      success: true,
      subscriptions: endpoints
    });
  } catch (err) {
    error('[PushNotifications] Error fetching subscriptions:', err);
    res.status(500).json({
      success: false,
      message: 'Internal server error'
    });
  }
});

/**
 * POST /api/push-notifications/generate-keys
 * Generate new VAPID keys (admin only)
 */
router.post('/generate-keys', csrfProtection, requireAdmin, (req, res) => {
  try {
    const configPath = join(DATA_DIR, 'config.json');
    const configData = JSON.parse(fs.readFileSync(configPath, 'utf8'));
    // A stale settings tab must not invalidate devices registered since it opened.
    const expected = req.body?.expectedPublicKey;
    if (expected !== undefined && expected !== (configData.pushNotifications?.vapidPublicKey || '')) {
      return res.status(409).json({
        success: false,
        message: 'The push keys have changed. Reload settings before generating new keys.'
      });
    }

    const keys = webPush.generateVAPIDKeys();
    const db = getDatabase();
    const vapidSubject = vapidContact(configData.pushNotifications?.vapidSubject, (req.user as any).email);
    configData.pushNotifications = {
      ...configData.pushNotifications,
      enabled: true,
      vapidPublicKey: keys.publicKey,
      vapidPrivateKey: keys.privateKey,
      vapidSubject
    };
    writeConfig(configPath, configData);
    if (!reloadConfig().success || !initializePushNotifications()) {
      throw new Error('Failed to activate VAPID keys');
    }

    // Clear all existing subscriptions since they're now invalid with new VAPID keys
    const deleteStmt = db.prepare('DELETE FROM push_subscriptions');
    const deleteResult = deleteStmt.run();
    info(`[PushNotifications] Cleared ${deleteResult.changes} existing subscription(s) - users will need to re-subscribe`);

    res.json({
      success: true,
      publicKey: keys.publicKey,
      // Subsequent settings saves restore this mask from the on-disk secret.
      privateKey: SECRET_MASK,
      vapidSubject,
      clearedSubscriptions: deleteResult.changes
    });
  } catch (err) {
    error('[PushNotifications] Error generating VAPID keys:', err);
    res.status(500).json({
      success: false,
      message: 'Failed to generate VAPID keys'
    });
  }
});

/**
 * POST /api/push-notifications/test
 * Send a test notification to the current user
 * Only accessible to managers and admins (for testing their subscription)
 */
router.post('/test', csrfProtection, requireManager, async (req, res) => {
  if (!isPushNotificationsEnabled()) {
    return res.status(503).json({
      success: false,
      message: 'Push notifications are not enabled on this server'
    });
  }

  try {
    const userId = (req.user as any).id;
    const userName = (req.user as any).name || (req.user as any).email;

    const title = await translateNotification('notifications.backend.testNotificationTitle', { userName });
    const body = await translateNotification('notifications.backend.testNotificationBody', { userName });

    const sent = await sendNotificationToUser(userId, {
      title,
      body,
      icon: '/icon-192.png',
      badge: '/icon-192.png',
      tag: 'test-notification',
      requireInteraction: false
    });

    if (sent === 0) {
      return res.status(409).json({
        success: false,
        message: 'No device accepted the notification. Check your subscription and try again.'
      });
    }

    res.json({
      success: true,
      message: 'Test notification sent'
    });
  } catch (err) {
    error('[PushNotifications] Error sending test notification:', err);
    res.status(500).json({
      success: false,
      message: 'Failed to send test notification'
    });
  }
});

export default router;
