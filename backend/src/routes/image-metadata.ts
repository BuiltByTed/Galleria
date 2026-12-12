/**
 * Image Metadata Routes
 * Provides endpoints for managing image titles and descriptions
 */

import express from 'express';
import * as db from '../database.js';
import { isMediaPathPart, mediaFile } from '../utils/media-file.js';
import { csrfProtection } from '../security.js';
import { requireManager } from '../auth/middleware.js';
import { generateStaticJSONFiles } from './static-json.js';
import { invalidateAlbumCache } from './albums.js';
import { getAlbumAccess, getValidShareLinkAlbum, isRequestAuthenticated } from '../utils/album-access.js';
import { error } from '../utils/logger.js';

const router = express.Router();

// Apply CSRF protection to all routes
router.use(csrfProtection);
router.use((_req, res, next) => {
  res.set('Cache-Control', 'private, no-store');
  next();
});

function sendAlbumAccessDenied(res: express.Response, access: { exists: boolean }): void {
  if (!access.exists) {
    res.status(404).json({ error: 'Album not found' });
    return;
  }

  res.status(403).json({ error: 'Access denied' });
}

/**
 * GET /api/image-metadata/all
 * Get all image metadata
 */
router.get('/all', async (req, res) => {
  try {
    const metadata = db.getAllMetadata();

    if (isRequestAuthenticated(req)) {
      res.json(metadata);
      return;
    }

    const accessibleAlbums = new Set<string>(
      db.getPublishedAlbums().map((album: { name: string }) => album.name)
    );
    const shareLinkAlbum = getValidShareLinkAlbum(req);

    if (shareLinkAlbum) {
      accessibleAlbums.add(shareLinkAlbum);
    }

    res.json(metadata.filter((item: { album: string }) => accessibleAlbums.has(item.album)));
  } catch (err) {
    error('[ImageMetadata] Failed to fetch all metadata:', err);
    res.status(500).json({ error: 'Failed to fetch metadata' });
  }
});

/**
 * GET /api/image-metadata/album/:album
 * Get all metadata for an album
 */
router.get('/album/:album', async (req, res) => {
  try {
    const { album } = req.params;
    const access = getAlbumAccess(req, album);

    if (!access.allowed) {
      sendAlbumAccessDenied(res, access);
      return;
    }

    const metadata = db.getAlbumMetadata(album);
    res.json(metadata);
  } catch (err) {
    error('[ImageMetadata] Failed to fetch album metadata:', err);
    res.status(500).json({ error: 'Failed to fetch album metadata' });
  }
});

/**
 * GET /api/image-metadata/:album/:filename
 * Get metadata for a specific image
 */
router.get('/:album/:filename', async (req, res) => {
  try {
    const { album, filename } = req.params;
    const access = getAlbumAccess(req, album, { video: filename });

    if (!access.allowed) {
      sendAlbumAccessDenied(res, access);
      return;
    }

    const metadata = db.getImageMetadata(album, filename);

    if (!metadata) {
      res.status(404).json({ error: 'Metadata not found' });
      return;
    }

    res.json(metadata);
  } catch (err) {
    error('[ImageMetadata] Failed to fetch image metadata:', err);
    res.status(500).json({ error: 'Failed to fetch metadata' });
  }
});

function writeMetadata(req: express.Request, res: express.Response) {
  const { title, description } = req.body ?? {};
  const creating = req.method === 'POST';
  const { album, filename } = creating ? (req.body ?? {}) : req.params;

  if (!isMediaPathPart(album) || !isMediaPathPart(filename) ||
      (title === undefined && description === undefined) ||
      (title != null && typeof title !== 'string') ||
      (description != null && typeof description !== 'string')) {
    res.status(400).json({ error: 'Invalid media or metadata fields' });
    return;
  }
  const item = db.getImageMetadata(album, filename);
  if (!item && !creating) {
    res.status(404).json({ error: 'Metadata not found' });
    return;
  }
  if (!item && (!db.getAlbumState(album) ||
      !/\.(?:jpe?g|png|gif|mp4|mov|avi|mkv|webm)$/i.test(filename) ||
      !mediaFile(req.app.get('photosDir'), album, filename))) {
    res.status(404).json({ error: 'Media not found' });
    return;
  }

  // Omitted fields are unchanged. Explicit null or an empty string clears the field.
  const nextTitle = title === undefined ? item?.title ?? null : title || null;
  const nextDescription = description === undefined ? item?.description ?? null : description || null;
  if (item) {
    db.updateImageMetadata(album, filename, nextTitle, nextDescription);
  } else {
    const type = /\.(?:mp4|mov|avi|mkv|webm)$/i.test(filename) ? 'video' : 'photo';
    db.saveImageMetadata(album, filename, nextTitle, nextDescription, type);
  }
  invalidateAlbumCache(album);
  void generateStaticJSONFiles(req.app.get('appRoot'));
  res.json({ success: true, message: creating ? 'Metadata saved successfully' : 'Metadata updated successfully' });
}

router.post('/', requireManager, express.json(), writeMetadata);
router.put('/:album/:filename', requireManager, express.json(), writeMetadata);

/**
 * DELETE /api/image-metadata/:album/:filename
 * Delete image metadata
 */
router.delete('/:album/:filename', requireManager, async (req, res) => {
  try {
    const { album, filename } = req.params;
    
    const success = db.deleteImageMetadata(album, filename);
    
    if (!success) {
      res.status(404).json({ error: 'Metadata not found' });
      return;
    }
    
    invalidateAlbumCache(album);
    void generateStaticJSONFiles(req.app.get('appRoot'));
    
    res.json({ 
      success: true, 
      message: 'Metadata deleted successfully' 
    });
  } catch (err) {
    error('[ImageMetadata] Failed to delete image metadata:', err);
    res.status(500).json({ error: 'Failed to delete metadata' });
  }
});

export default router;
