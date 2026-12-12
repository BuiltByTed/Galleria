/**
 * Download Tracker Service
 * Tracks photo/video downloads and sends notifications
 */

import { Request, Response, NextFunction } from 'express';
import { sendNotificationToUser } from '../push-notifications.js';
import { translateNotification } from '../i18n-backend.js';
import { getActiveAdminIds } from '../database-users.js';
import { error } from '../utils/logger.js';

/**
 * Middleware to track downloads and send notifications
 * Place before express.static to intercept download requests
 */
export function downloadTrackingMiddleware(req: Request, res: Response, next: NextFunction): void {
  const match = /^\/download\/([^/]+)\/([^/]+)$/.exec(req.path);
  if (req.method !== 'GET' || !match) return next();

  let album: string;
  let filename: string;
  try {
    album = decodeURIComponent(match[1]);
    filename = decodeURIComponent(match[2]);
  } catch {
    return next();
  }

  // Only notify once a complete file has finished sending. A missing file,
  // cache revalidation, partial range, or aborted response is not a download.
  res.once('finish', () => {
    if (res.statusCode === 200) void notifyDownload(album, filename);
  });
  next();
}

/**
 * Send download notification to all admins
 */
async function notifyDownload(album: string, filename: string): Promise<void> {
  try {
    const admins = getActiveAdminIds();

    for (const adminId of admins) {
      const title = await translateNotification('notifications.backend.photoDownloadedTitle', {
        albumName: album,
        filename
      });
      const body = await translateNotification('notifications.backend.photoDownloadedBody', {
        albumName: album,
        filename
      });

      await sendNotificationToUser(adminId, {
        title,
        body,
        tag: 'photo-downloaded',
        requireInteraction: false,
        data: {
          type: 'photo-download',
          album,
          filename
        }
      }, 'photoDownloaded');
    }
  } catch (err) {
    error('[DownloadTracker] Failed to send download notification:', err);
  }
}
