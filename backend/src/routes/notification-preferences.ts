/** Admin controls for site-wide push notification events. */

import express from 'express';
import fs from 'node:fs';
import path from 'node:path';
import { requireAdmin } from '../auth/middleware.js';
import { csrfProtection } from '../security.js';
import {
  getNotificationPreferences,
  normalizeNotificationPreferences,
  DEFAULT_NOTIFICATION_PREFERENCES,
  NOTIFICATION_CATEGORIES,
  type NotificationPreferences
} from '../notification-preferences.js';
import { DATA_DIR, reloadConfig } from '../config.js';
import { error as logError } from '../utils/logger.js';
import { writeConfig } from '../utils/write-config.js';

const router = express.Router();

router.get('/', requireAdmin, (_req, res) => {
  res.json({
    success: true,
    preferences: getNotificationPreferences(),
    categories: NOTIFICATION_CATEGORIES
  });
});

function savePreferences(res: express.Response, updates: Partial<NotificationPreferences>) {
  try {
    const configPath = path.join(DATA_DIR, 'config.json');
    const config = JSON.parse(fs.readFileSync(configPath, 'utf8'));
    const preferences = {
      ...normalizeNotificationPreferences(config.notificationPreferences),
      ...updates
    };
    config.notificationPreferences = preferences;
    writeConfig(configPath, config);
    if (!reloadConfig().success) throw new Error('Failed to reload configuration');
    res.json({ success: true, preferences });
  } catch (err) {
    logError('[NotificationPreferences] Error saving preferences:', err);
    res.status(500).json({ success: false, message: 'Failed to save notification preferences' });
  }
}

router.put('/', csrfProtection, requireAdmin, (req, res) => {
  const prefs = req.body?.preferences;
  if (!prefs || typeof prefs !== 'object' || Array.isArray(prefs) ||
      Object.entries(prefs).some(([key, value]) =>
        !Object.prototype.hasOwnProperty.call(DEFAULT_NOTIFICATION_PREFERENCES, key) || typeof value !== 'boolean'
      )) {
    return res.status(400).json({ success: false, message: 'Invalid notification preferences' });
  }
  savePreferences(res, prefs);
});

router.post('/reset', csrfProtection, requireAdmin, (_req, res) => {
  savePreferences(res, DEFAULT_NOTIFICATION_PREFERENCES);
});

export default router;
