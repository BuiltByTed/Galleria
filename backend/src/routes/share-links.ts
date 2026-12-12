/**
 * Share Links Routes
 * Handles creating and validating share links for unpublished albums
 */

import { Router, Request, Response } from "express";
import { csrfProtection } from "../security.js";
import { requireManager } from '../auth/middleware.js';
import { 
  createShareLink,
  getAlbumState,
  getImageMetadata,
  getShareLinkBySecret, 
  isShareLinkExpired,
  deleteShareLink,
  deleteShareLinksForAlbum,
  getShareLinksForAlbum
} from "../database.js";
import { getSharedVideo } from '../utils/album-access.js';
import { isMediaPathPart } from '../utils/media-file.js';
import { error, info } from '../utils/logger.js';
import { notifyShareEvent } from '../utils/share-notifications.js';

const router = Router();

router.use((_req, res, next) => {
  res.set('Cache-Control', 'private, no-store');
  next();
});

/**
 * Sanitize album name
 */
const sanitizeName = (name: string): string | null => {
  if (typeof name !== "string") {
    return null;
  }
  if (!/^[a-zA-Z0-9 _-]+$/.test(name)) {
    return null;
  }
  return name.trim();
};

// Only an omitted field means an album link. Never silently broaden an invalid video request.
function resolveVideoId(album: string, filename: unknown, res: Response): number | null | undefined {
  if (filename === undefined) return null;
  if (!isMediaPathPart(filename)) {
    res.status(400).json({ error: 'Invalid video filename' });
    return;
  }
  const video = getImageMetadata(album, filename);
  if (video?.media_type !== 'video') {
    res.status(404).json({ error: 'Video not found' });
    return;
  }
  return video.id;
}

/**
 * Create a new share link for an album
 * POST /api/share-links/create
 * Body: { album: string, expirationMinutes: number | null, videoFilename?: string }
 */
router.post("/create", csrfProtection, requireManager, async (req: Request, res: Response): Promise<void> => {
  try {
    const { album, expirationMinutes, videoFilename } = req.body ?? {};
    
    if (!album) {
      res.status(400).json({ error: 'Album name is required' });
      return;
    }

    const sanitizedAlbum = sanitizeName(album);
    if (!sanitizedAlbum) {
      res.status(400).json({ error: 'Invalid album name' });
      return;
    }

    if (!getAlbumState(sanitizedAlbum)) {
      res.status(404).json({ error: 'Album not found' });
      return;
    }

    const videoId = resolveVideoId(sanitizedAlbum, videoFilename, res);
    if (videoId === undefined) return;

    // Use elapsed time so daylight saving changes do not affect link lifetime.
    let expiresAt: string | null = null;
    if (expirationMinutes !== null && expirationMinutes !== undefined) {
      const expirationDate = new Date(typeof expirationMinutes === 'number'
        ? Date.now() + expirationMinutes * 60_000 : NaN);
      if (!Number.isSafeInteger(expirationMinutes) || expirationMinutes < 1 ||
          !Number.isFinite(expirationDate.getTime())) {
        res.status(400).json({ error: 'Invalid link lifetime' });
        return;
      }
      expiresAt = expirationDate.toISOString();
    }

    // Create the share link
    const shareLink = createShareLink(sanitizedAlbum, expiresAt, videoId);
    
    info(`Created share link for album "${sanitizedAlbum}" (expires: ${expiresAt || 'never'})`);

    // Schedule expiry timer if link has an expiration date
    if (expiresAt) {
      const { scheduleNewShareLinkExpiry } = await import('../services/share-link-expiry-tracker.js');
      scheduleNewShareLinkExpiry(shareLink.id);
    }

    const creator = req.user as { name?: string; email: string };
    void notifyShareEvent('shareLinkCreated', sanitizedAlbum, creator.name || creator.email);

    res.json({
      success: true,
      shareLink: {
        id: shareLink.id,
        videoFilename: videoFilename ?? null,
        album: shareLink.album,
        secretKey: shareLink.secret_key,
        expiresAt: shareLink.expires_at,
        createdAt: shareLink.created_at
      }
    });
  } catch (err) {
    error('[ShareLinks] Failed to create share link:', err);
    res.status(500).json({ error: 'Failed to create share link' });
  }
});

/**
 * Validate a share link and return album info if valid
 * GET /api/share-links/validate/:secretKey
 */
router.get("/validate/:secretKey", async (req: Request, res: Response): Promise<void> => {
  try {
    const { secretKey } = req.params;
    
    if (!secretKey || !/^[a-f0-9]{64}$/i.test(secretKey)) {
      res.status(400).json({ 
        error: 'Invalid secret key format',
        valid: false 
      });
      return;
    }

    // Get the share link
    const shareLink = getShareLinkBySecret(secretKey);
    
    if (!shareLink) {
      res.status(404).json({ 
        error: 'Share link not found',
        valid: false 
      });
      return;
    }

    // Check if expired
    if (isShareLinkExpired(shareLink)) {
      res.status(410).json({ 
        error: 'Share link has expired',
        valid: false,
        expired: true
      });
      return;
    }

    const video = getSharedVideo(shareLink);
    if (shareLink.video_id !== null && !video) {
      res.status(404).json({ error: 'Video not found', valid: false });
      return;
    }

    // Valid share link
    res.json({
      valid: true,
      videoFilename: video?.filename ?? null,
      album: shareLink.album,
      expiresAt: shareLink.expires_at
    });
  } catch (err) {
    error('[ShareLinks] Failed to validate share link:', err);
    res.status(500).json({ 
      error: 'Failed to validate share link',
      valid: false 
    });
  }
});

/**
 * Get album-wide links or links restricted to a specific video (manager access)
 * GET /api/share-links/album/:album?videoFilename=...
 */
router.get("/album/:album", requireManager, async (req: Request, res: Response): Promise<void> => {
  try {
    const { album } = req.params;
    
    const sanitizedAlbum = sanitizeName(album);
    if (!sanitizedAlbum) {
      res.status(400).json({ error: 'Invalid album name' });
      return;
    }

    const { videoFilename } = req.query;
    const videoId = resolveVideoId(sanitizedAlbum, videoFilename, res);
    if (videoId === undefined) return;
    const shareLinks = getShareLinksForAlbum(sanitizedAlbum).filter(link => link.video_id === videoId);
    
    res.json({
      success: true,
      videoFilename: videoFilename ?? null,
      shareLinks: shareLinks.map(link => ({
        id: link.id,
        videoFilename: videoFilename ?? null,
        album: link.album,
        secretKey: link.secret_key,
        expiresAt: link.expires_at,
        createdAt: link.created_at,
        expired: isShareLinkExpired(link)
      }))
    });
  } catch (err) {
    error('[ShareLinks] Failed to get share links:', err);
    res.status(500).json({ error: 'Failed to get share links' });
  }
});

/**
 * Delete all share links for an album (manager access)
 * DELETE /api/share-links/album/:album
 */
router.delete("/album/:album", csrfProtection, requireManager, async (req: Request, res: Response): Promise<void> => {
  try {
    const { album } = req.params;
    
    const sanitizedAlbum = sanitizeName(album);
    if (!sanitizedAlbum) {
      res.status(400).json({ error: 'Invalid album name' });
      return;
    }

    // Get share link IDs before deleting so we can cancel timers
    const existingLinks = getShareLinksForAlbum(sanitizedAlbum);
    const linkIds = existingLinks.map(link => link.id);

    // Delete the share links
    const deletedCount = deleteShareLinksForAlbum(sanitizedAlbum);
    
    info(`[ShareLinks] Deleted ${deletedCount} share links for album: ${sanitizedAlbum}`);

    // Cancel expiry timers for deleted links
    if (linkIds.length > 0) {
      const { cancelShareLinkExpiryTimer } = await import('../services/share-link-expiry-tracker.js');
      for (const linkId of linkIds) {
        cancelShareLinkExpiryTimer(linkId);
      }
    }

    res.json({
      success: true,
      deletedCount
    });
  } catch (err) {
    error('[ShareLinks] Failed to delete share links:', err);
    res.status(500).json({ error: 'Failed to delete share links' });
  }
});

/**
 * Delete a single share link by id (manager access)
 * DELETE /api/share-links/:id
 */
router.delete("/:id", csrfProtection, requireManager, async (req: Request, res: Response): Promise<void> => {
  try {
    const id = Number(req.params.id);
    if (!/^[1-9]\d*$/.test(req.params.id) || !Number.isSafeInteger(id)) {
      res.status(400).json({ error: 'Invalid share link id' });
      return;
    }

    const deleted = deleteShareLink(id);
    if (!deleted) {
      res.status(404).json({ error: 'Share link not found' });
      return;
    }

    info(`[ShareLinks] Deleted share link id=${id}`);

    const { cancelShareLinkExpiryTimer } = await import('../services/share-link-expiry-tracker.js');
    cancelShareLinkExpiryTimer(id);

    res.json({
      success: true,
      deletedId: id
    });
  } catch (err) {
    error('[ShareLinks] Failed to delete share link:', err);
    res.status(500).json({ error: 'Failed to delete share link' });
  }
});

export default router;
