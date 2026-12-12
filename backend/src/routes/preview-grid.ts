/**
 * Preview Grid Generator
 * Creates 2x2 grid images from album photos for social media previews
 */

import { Router, Request, Response } from "express";
import sharp from "sharp";
import path from "path";
import { getAlbumState, getShareLinkBySecret, isShareLinkExpired, getImagesForHomepage, getImagesInAlbum } from "../database.js";
import { getCurrentConfig } from "../config.js";
import { getAlbumAccess, getSharedVideo, hasUniquePoster, videoPosterName } from '../utils/album-access.js';
import { mediaFile } from '../utils/media-file.js';
import { error } from '../utils/logger.js';
import { notifyShareEvent } from '../utils/share-notifications.js';

const router = Router();

router.use((_req, res, next) => {
  res.set('Cache-Control', 'private, no-store');
  next();
});

/**
 * Create a circular avatar with white border
 */
async function createCircularAvatar(avatarPath: string, size: number): Promise<Buffer> {
  const borderWidth = 6;
  const innerSize = size - (borderWidth * 2);
  
  // Create circular mask
  const circleMask = Buffer.from(
    `<svg width="${innerSize}" height="${innerSize}">
      <circle cx="${innerSize / 2}" cy="${innerSize / 2}" r="${innerSize / 2}" fill="white"/>
    </svg>`
  );
  
  // Process avatar: resize and apply circular mask
  const circularAvatar = await sharp(avatarPath)
    .resize(innerSize, innerSize, { fit: 'cover', position: 'center' })
    .composite([{
      input: circleMask,
      blend: 'dest-in'
    }])
    .toBuffer();
  
  // Create white circle border background
  const whiteBorder = Buffer.from(
    `<svg width="${size}" height="${size}">
      <circle cx="${size / 2}" cy="${size / 2}" r="${size / 2}" fill="white"/>
    </svg>`
  );
  
  // Composite avatar on white border
  const avatarWithBorder = await sharp(whiteBorder)
    .composite([{
      input: circularAvatar,
      left: borderWidth,
      top: borderWidth
    }])
    .png()
    .toBuffer();
  
  return avatarWithBorder;
}

type PreviewMedia = { album: string; filename: string; media_type: 'photo' | 'video' };

function previewFile(photosDir: string, optimizedDir: string, media: PreviewMedia) {
  const isVideo = media.media_type === 'video';
  const filename = isVideo ? videoPosterName(media.filename) : media.filename;
  return mediaFile(optimizedDir, 'thumbnail', media.album, filename)
    ?? mediaFile(optimizedDir, 'modal', media.album, filename)
    ?? (isVideo ? undefined : mediaFile(photosDir, media.album, filename));
}

// Use indexed media in gallery order, never arbitrary files in a directory.
// One image fills the preview. With three images, the first spans both rows.
async function sendPreview(req: Request, res: Response, media: PreviewMedia[]) {
  const photosDir = req.app.get('photosDir');
  const optimizedDir = req.app.get('optimizedDir') ?? path.resolve(photosDir, '../optimized');
  const files: string[] = [];
  for (const item of media.slice(0, 4)) {
    const file = previewFile(photosDir, optimizedDir, item);
    if (file) files.push(file);
  }
  if (!files.length) {
    res.status(404).json({ error: 'No preview available' });
    return;
  }
  const width = 1200;
  const height = 630;
  const layers: Array<{ input: Buffer; left: number; top: number }> = await Promise.all(files.map(async (file, index) => {
    const cellWidth = files.length === 1 ? width : width / 2;
    const tall = files.length < 3 || (files.length === 3 && index === 0);
    const cellHeight = tall ? height : height / 2;
    const input = await sharp(file).rotate().resize(cellWidth, cellHeight, { fit: 'cover' }).toBuffer();
    return {
      input,
      left: files.length === 3 && index === 2 ? cellWidth : (index % 2) * cellWidth,
      top: index > 1 ? cellHeight : 0
    };
  }));

  const avatar = getCurrentConfig().branding?.avatarPath || '/photos/avatar.png';
  if (typeof avatar === 'string' && avatar.startsWith('/photos/')) {
    const file = mediaFile(photosDir, avatar.slice('/photos/'.length));
    if (file) {
      try {
        layers.push({ input: await createCircularAvatar(file, 120), left: 20, top: height - 140 });
      } catch (err) {
        error('[PreviewGrid] Failed to add avatar overlay:', err);
      }
    }
  }
  const grid = await sharp({ create: { width, height, channels: 3, background: '#141414' } })
    .composite(layers).jpeg({ quality: 90 }).toBuffer();
  res.type('image/jpeg').send(grid);
}

router.get('/album/:albumName', async (req, res) => {
  const { albumName } = req.params;
  const access = getAlbumAccess(req, albumName);
  if (!access.allowed) {
    res.status(access.exists ? 403 : 404).json({ error: access.exists ? 'Access denied' : 'Album not found' });
    return;
  }
  await sendPreview(req, res, getImagesInAlbum(albumName));
});

router.get('/homepage', async (req, res) => {
  await sendPreview(req, res, getImagesForHomepage().filter(item => item.album !== 'homepage'));
});

/**
 * GET /api/preview-grid/shared/:secretKey
 * Generate a 2x2 grid preview for a shared album
 */
router.get("/shared/:secretKey", async (req: Request, res: Response): Promise<void> => {
  try {
    const { secretKey } = req.params;
    
    // Validate secret key format
    if (!secretKey || !/^[a-f0-9]{64}$/i.test(secretKey)) {
      res.status(404).json({ error: "Invalid share link" });
      return;
    }
    
    // Look up share link
    const shareLink = getShareLinkBySecret(secretKey);
    
    if (!shareLink) {
      res.status(404).json({ error: "Share link not found" });
      return;
    }
    
    // Check if expired
    if (isShareLinkExpired(shareLink)) {
      res.status(410).json({ error: "Share link has expired" });
      return;
    }
    
    if (req.headers['x-meta-injection'] !== 'true' && req.method === 'GET') {
      void notifyShareEvent('shareLinkShared', shareLink.album);
    }
    const video = getSharedVideo(shareLink);
    if (!getAlbumState(shareLink.album) || (shareLink.video_id !== null && (!video || !hasUniquePoster(video)))) {
      res.status(404).json({ error: 'No preview available' });
      return;
    }
    await sendPreview(req, res, video ? [video] : getImagesInAlbum(shareLink.album));
  } catch (err) {
    error("[PreviewGrid] Failed to generate shared album preview grid:", err);
    res.status(500).json({ error: "Failed to generate preview grid" });
  }
});

export default router;
