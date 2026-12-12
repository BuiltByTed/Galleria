/**
 * Share Link Expiry Tracker Service
 * Uses precise timers to notify admins exactly when share links expire
 */

import { getDatabase } from '../database.js';
import { sendNotificationToUser } from '../push-notifications.js';
import { translateNotification } from '../i18n-backend.js';
import { getActiveAdminIds } from '../database-users.js';
import { info, error, warn } from '../utils/logger.js';

interface ShareLink {
  id: number;
  album: string;
  expires_at: string | null;
  notified: number; // 0 = not notified, 1 = notified
}

// Store active timers by share link ID
const expiryTimers = new Map<number, NodeJS.Timeout>();
const notifying = new Set<number>();

// Maximum setTimeout delay (about 24.8 days in milliseconds)
const MAX_TIMEOUT_MS = 2147483647;

/**
 * Send notification to all admins about an expired share link
 */
async function notifyExpiredLink(link: ShareLink): Promise<void> {
  const admins = getActiveAdminIds();

  for (const adminId of admins) {
    const title = await translateNotification(
      'notifications.backend.shareLinkExpiredTitle',
      { albumName: link.album }
    );
    const body = await translateNotification(
      'notifications.backend.shareLinkExpiredBody',
      { albumName: link.album }
    );

    await sendNotificationToUser(adminId, {
      title,
      body,
      icon: '/icon-192.png',
      badge: '/icon-192.png',
      tag: 'share-link-expired',
      requireInteraction: false
    }, 'shareLinkExpired');
  }
}

/**
 * Schedule a timer for a specific share link expiration
 */
function scheduleExpiryTimer(link: ShareLink): void {
  cancelShareLinkExpiryTimer(link.id);
  if (!link.expires_at || link.notified !== 0 || notifying.has(link.id)) return;

  const delay = Date.parse(link.expires_at) - Date.now();
  if (!Number.isFinite(delay)) {
    warn(`[ShareLinkExpiryTracker] Invalid expiry for link ${link.id}`);
    return;
  }

  if (delay <= 0) {
    notifying.add(link.id);
    void notifyExpiredLink(link).then(() => {
      getDatabase().prepare(
        'UPDATE share_links SET notified = 1 WHERE id = ? AND expires_at = ?'
      ).run(link.id, link.expires_at);
    }).catch(err => {
      error('[ShareLinkExpiryTracker] Failed to notify about expired link:', err);
    }).finally(() => notifying.delete(link.id));
    return;
  }

  // Re-read on every wakeup, including short timers. Moves, deletions and
  // renames may have changed the target since it was scheduled.
  const timer = setTimeout(() => {
    expiryTimers.delete(link.id);
    scheduleNewShareLinkExpiry(link.id);
  }, Math.min(delay, MAX_TIMEOUT_MS));
  expiryTimers.set(link.id, timer.unref());
}

/**
 * Load all share links from database and schedule timers
 */
export function loadAndScheduleExpiryTimers(): void {
  try {
    info('[ShareLinkExpiryTracker] Loading share links from database to schedule expiry timers...');

    // Find all share links with expiration dates that haven't been notified
    const stmt = getDatabase().prepare(`
      SELECT id, album, expires_at, notified
      FROM share_links
      WHERE expires_at IS NOT NULL
        AND notified = 0
    `);

    const links = stmt.all() as ShareLink[];

    if (links.length === 0) {
      info('[ShareLinkExpiryTracker] No active share links with expiration found');
      return;
    }

    info(`[ShareLinkExpiryTracker] Found ${links.length} share link(s) with expiration, scheduling timers...`);

    // Schedule a timer for each link
    for (const link of links) {
      scheduleExpiryTimer(link);
    }

    info('[ShareLinkExpiryTracker] All expiry timers scheduled');
  } catch (err) {
    error('[ShareLinkExpiryTracker] Error loading and scheduling expiry timers:', err);
  }
}

/**
 * Schedule expiry timer for a newly created share link
 * Call this when creating a new share link
 */
export function scheduleNewShareLinkExpiry(linkId: number): void {
  try {
    const stmt = getDatabase().prepare(`
      SELECT id, album, expires_at, notified
      FROM share_links
      WHERE id = ?
    `);

    const link = stmt.get(linkId) as ShareLink | undefined;

    if (link) scheduleExpiryTimer(link);
    else cancelShareLinkExpiryTimer(linkId);
  } catch (err) {
    error('[ShareLinkExpiryTracker] Error scheduling new share link expiry:', err);
  }
}

/**
 * Cancel expiry timer for a deleted share link
 * Call this when deleting a share link
 */
export function cancelShareLinkExpiryTimer(linkId: number): void {
  const timer = expiryTimers.get(linkId);
  if (timer) {
    clearTimeout(timer);
    expiryTimers.delete(linkId);
    info(`[ShareLinkExpiryTracker] Cancelled expiry timer for link ${linkId}`);
  }
}

/**
 * Start share link expiry tracking
 * Loads all existing links from database and schedules precise timers
 */
export function startShareLinkExpiryTracking(): void {
  info('[ShareLinkExpiryTracker] Starting share link expiry tracking with precise timers');
  loadAndScheduleExpiryTimers();
}
