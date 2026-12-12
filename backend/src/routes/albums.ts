/**
 * Route handler for album-related endpoints.
 * This file contains routes for retrieving albums and photos,
 * as well as helper functions for file system operations.
 */

import { Router, Request, Response } from "express";
import fs from "fs";
import path from "path";
import exifr from "exifr";
import {
  getAlbumState,
  getDatabase,
  getAllAlbums,
  saveAlbum,
  getImageMetadata,
  getImagesInAlbum,
  getImagesForHomepage,
  getShareLinkBySecret,
  isShareLinkExpired,
  getAllFolders,
  getPublishedFolders,
  incrementAlbumViewCount
} from "../database.js";
import { currentSessionUser } from '../auth/middleware.js';
import { getAlbumAccess, getSharedVideo } from '../utils/album-access.js';
import { getCurrentConfig } from '../config.js';
import { isMediaPathPart, mediaFile } from '../utils/media-file.js';
import { albumJSON, homepageJSON, mediaResponse } from '../utils/media-json.js';
import { error, warn, debug } from '../utils/logger.js';
import { notifyShareEvent } from '../utils/share-notifications.js';

const router = Router();

router.use(['/api/albums', '/api/photos', '/api/videos', '/api/shared', '/api/random-photos'], (_req, res, next) => {
  res.set('Cache-Control', 'private, no-store');
  next();
});

// In-memory cache for album photos
interface CacheEntry {
  photos: ReturnType<typeof mediaResponse>[];
  downloadsEnabled: boolean;
  timestamp: number;
}

const albumCache = new Map<string, CacheEntry>();
const CACHE_TTL = 5 * 60 * 1000; // 5 minutes

// Function to invalidate cache for an album
export const invalidateAlbumCache = (albumName?: string) => {
  if (albumName) {
    albumCache.delete(albumName);
    debug(`[Albums] Cache invalidated for album: ${albumName}`);
  } else {
    albumCache.clear();
    debug('[Albums] All album caches cleared');
  }
};

/**
 * Sanitize path input to prevent directory traversal attacks.
 * @param input - User-provided path component
 * @returns Sanitized path component or null if invalid
 */
const sanitizePath = (input: string): string | null => {
  // Remove any path traversal attempts
  if (
    !input ||
    input.includes("..") ||
    input.includes("/") ||
    input.includes("\\")
  ) {
    return null;
  }
  // Allow alphanumeric characters, spaces, hyphens, and underscores
  if (!/^[a-zA-Z0-9 _-]+$/.test(input)) {
    return null;
  }
  return input.trim();
};

// A meta-tag lookup is not a gallery view. Track both the compact and fallback endpoints.
function trackView(req: Request, album: string): void {
  if (req.method !== 'GET' || req.headers['x-meta-injection'] === 'true') return;
  try {
    incrementAlbumViewCount(album);
  } catch (err) {
    warn('[Albums] Failed to increment view count:', err);
  }
}

/**
 * Helper function to shuffle an array using Fisher-Yates algorithm.
 * @param array - Array to shuffle
 * @returns Shuffled array
 */
const shuffleArray = <T>(array: T[]): T[] => {
  const shuffled = [...array];
  for (let i = shuffled.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [shuffled[i], shuffled[j]] = [shuffled[j], shuffled[i]];
  }
  return shuffled;
};

router.get("/api/albums", (req: Request, res) => {
  const user = currentSessionUser(req);
  const isAuthenticated = Boolean(user);
  let states = getAllAlbums().filter(album => album.name !== 'homepage');

  // Preserve manual folder import for existing installations. Anonymous reads
  // should never trigger a filesystem scan or create rows in the database.
  if ((user?.role === 'manager' || user?.role === 'admin') && states.length === 0) {
    const photosDir = req.app.get("photosDir");
    if (fs.existsSync(photosDir)) {
      for (const entry of fs.readdirSync(photosDir, { withFileTypes: true })) {
        if (entry.isDirectory() && sanitizePath(entry.name) === entry.name &&
            !/^(homepage|albums-list|_metadata)$/i.test(entry.name)) {
          saveAlbum(entry.name, false);
        }
      }
      states = getAllAlbums().filter(album => album.name !== 'homepage');
    }
  }

  const counts = new Map<string, number>();
  if (isAuthenticated) {
    const rows = getDatabase().prepare('SELECT album, COUNT(*) AS count FROM image_metadata GROUP BY album').all();
    for (const row of rows) counts.set(row.album, row.count);
  }
  const albums = states.filter(album => isAuthenticated || album.published)
    .map(({ name, published, show_on_homepage, downloads_enabled, folder_id }) =>
      ({ name, published, show_on_homepage, downloads_enabled, folder_id,
        photoCount: isAuthenticated ? counts.get(name) ?? 0 : undefined }));
  res.json({ albums, folders: isAuthenticated ? getAllFolders() : getPublishedFolders() });
});

// Read live visibility and titles, even when a static file refresh is in flight.
router.get("/api/albums/homepage/photos-json", (_req, res) => {
  res.json(homepageJSON());
});

// Shared handler for static JSON
const serveAlbumJSON = (req: Request, res: Response, albumName: string): void => {
  // Sanitize album parameter to prevent path traversal
  const sanitizedAlbum = sanitizePath(albumName);
  if (!sanitizedAlbum) {
    res.status(400).json({ error: "Invalid album name" });
    return;
  }

  const access = getAlbumAccess(req, sanitizedAlbum);

  if (!access.exists) {
    res.status(404).json({ error: "Album not found" });
    return;
  }

  if (!access.allowed) {
    res.status(403).json({ error: "Access denied" });
    return;
  }

  if (!access.albumState?.published) {
    // Clients fall back to /photos to get the unpublished album flag.
    res.status(404).json({ error: "Album JSON not found" });
    return;
  }
  const photos = albumJSON(sanitizedAlbum, access.albumState.downloads_enabled);
  trackView(req, sanitizedAlbum);
  res.json(photos);
};

// Get static JSON for an album
router.get("/api/albums/:album/photos-json", (req: Request, res): void => {
  serveAlbumJSON(req, res, req.params.album);
});

// Shared handler for album photos
const serveAlbumPhotos = (req: Request, res: Response, albumName: string): void => {
  const startTime = Date.now();

  // Sanitize album parameter to prevent path traversal
  const sanitizedAlbum = sanitizePath(albumName);
  if (!sanitizedAlbum) {
    res.status(400).json({ error: "Invalid album name" });
    return;
  }

  const photosDir = req.app.get("photosDir");
  const albumPath = path.join(photosDir, sanitizedAlbum);

  const access = getAlbumAccess(req, sanitizedAlbum);

  if (!access.exists) {
    res.status(404).json({ error: "Album not found" });
    return;
  }

  if (!access.allowed) {
    res.status(403).json({ error: "Access denied" });
    return;
  }

  const albumState = access.albumState!;
  
  // Check if album directory exists
  if (!fs.existsSync(albumPath) || !fs.lstatSync(albumPath).isDirectory()) {
    res.status(404).json({ error: "Album not found" });
    return;
  }

  trackView(req, sanitizedAlbum);

  // Check cache first
  const cached = albumCache.get(sanitizedAlbum);
  const now = Date.now();
  
  if (cached && cached.downloadsEnabled === albumState.downloads_enabled && (now - cached.timestamp) < CACHE_TTL) {
    const duration = Date.now() - startTime;
    debug(`[Albums] Cache hit for album: ${sanitizedAlbum} (${cached.photos.length} photos, ${duration}ms)`);
    // Return cached photos with published state
    res.json({
      photos: cached.photos,
      published: albumState.published,
      downloads_enabled: albumState.downloads_enabled
    });
    return;
  }

  // Cache miss or expired - fetch from the database
  debug(`[Albums] Cache miss for album: ${sanitizedAlbum}`);
  const fetchStart = Date.now();
  const photos = getImagesInAlbum(sanitizedAlbum).map(img => mediaResponse(img, albumState.downloads_enabled));
  const fetchDuration = Date.now() - fetchStart;
  
  // Store in cache
  albumCache.set(sanitizedAlbum, {
    photos,
    downloadsEnabled: albumState.downloads_enabled,
    timestamp: now
  });
  
  const totalDuration = Date.now() - startTime;
  debug(`[Albums] Fetched ${photos.length} photos in ${fetchDuration}ms, total request: ${totalDuration}ms`);
  
  // Return photos with published state
  res.json({
    photos,
    published: albumState.published,
    downloads_enabled: albumState.downloads_enabled
  });
};

// Get album photos
router.get("/api/albums/:album/photos", (req: Request, res): void => {
  serveAlbumPhotos(req, res, req.params.album);
});

// Get all photos from albums configured for homepage in random order
router.get("/api/random-photos", (req: Request, res) => {
  // Only return photos from albums that have show_on_homepage = true
  const images = getImagesForHomepage().filter(img => img.album !== 'homepage');
  
  const allPhotos = images.map(img => mediaResponse(img, img.downloads_enabled));
  res.json(getCurrentConfig().branding?.shuffleHomepage === false ? allPhotos : shuffleArray(allPhotos));
});

// Get shared album by secret key
router.get("/api/shared/:secretKey", async (req: Request, res): Promise<void> => {
  const { secretKey } = req.params;

  // Validate secret key format (64 hex characters)
  if (!secretKey || !/^[a-f0-9]{64}$/i.test(secretKey)) {
    res.status(404).json({ error: "Invalid share link" });
    return;
  }

  // Look up the share link
  const shareLink = getShareLinkBySecret(secretKey);
  
  if (!shareLink) {
    res.status(404).json({ error: "Share link not found" });
    return;
  }

  const expired = isShareLinkExpired(shareLink);
  if (req.headers['x-meta-injection'] !== 'true' && req.method === 'GET') {
    void notifyShareEvent(expired ? 'shareLinkExpiredAccessed' : 'shareLinkAccessed', shareLink.album);
  }
  if (expired) {
    res.status(410).json({ error: "Share link has expired", expired: true });
    return;
  }

  // Get the album name
  const album = shareLink.album;
  const photosDir = req.app.get("photosDir");
  const state = getAlbumState(album);
  const video = getSharedVideo(shareLink);
  if (!state || !isMediaPathPart(album) || (shareLink.video_id !== null && !video)) {
    res.status(404).json({ error: "Shared media not found" });
    return;
  }
  const albumPath = path.join(photosDir, album);
  
  // Check if album directory exists
  if (!fs.existsSync(albumPath) || !fs.lstatSync(albumPath).isDirectory()) {
    res.status(404).json({ error: "Album not found" });
    return;
  }

  const photos = (video ? [video] : getImagesInAlbum(album)).map(img => mediaResponse(img, state.downloads_enabled));
  
  res.json({
    album,
    photos,
    videoFilename: video?.filename ?? null,
    expiresAt: shareLink.expires_at
  });
});

// Shared handler for EXIF data
const servePhotoEXIF = async (req: Request, res: Response, albumName: string, filename: string): Promise<void> => {
  // Sanitize inputs to prevent path traversal
  const sanitizedAlbum = sanitizePath(albumName);
  const sanitizedFilename = isMediaPathPart(filename) ? filename : null;
  
  if (!sanitizedAlbum || !sanitizedFilename) {
    res.status(400).json({ error: "Invalid album or filename" });
    return;
  }

  // Ensure the filename has an image extension
  if (!/\.(jpg|jpeg|png|gif)$/i.test(sanitizedFilename)) {
    res.status(400).json({ error: "Invalid image file" });
    return;
  }

  const access = getAlbumAccess(req, sanitizedAlbum);

  if (!access.exists) {
    res.status(404).json({ error: "Image not found" });
    return;
  }

  if (!access.allowed) {
    res.status(403).json({ error: "Access denied" });
    return;
  }

  try {
    const photosDir = req.app.get("photosDir");
    const filePath = mediaFile(photosDir, sanitizedAlbum, sanitizedFilename);
    
    // Check if file exists
    if (!filePath || getImageMetadata(sanitizedAlbum, sanitizedFilename)?.media_type !== 'photo') {
      res.status(404).json({ error: "Image not found" });
      return;
    }

    // Extract EXIF data
    const exif = await exifr.parse(filePath);
    
    if (!exif) {
      res.json({ message: "No EXIF data found" });
      return;
    }

    // The viewer only needs these fields. Do not publish GPS coordinates,
    // serial numbers, owner names, or arbitrary private maker notes.
    const fields = ['Make', 'Model', 'LensModel', 'FocalLength', 'FNumber', 'ExposureTime', 'ISO', 'DateTimeOriginal'];
    const user = currentSessionUser(req);
    if (user?.role === 'manager' || user?.role === 'admin') {
      fields.push('latitude', 'longitude', 'GPSLatitude', 'GPSLatitudeRef', 'GPSLongitude', 'GPSLongitudeRef');
    }
    res.json(Object.fromEntries(fields.filter(key => exif[key] !== undefined).map(key => [key, exif[key]])));
  } catch (err) {
    error(`[Albums] Failed to read EXIF for ${albumName}/${filename}:`, err);
    res.status(500).json({ error: "Failed to read EXIF data" });
  }
};

// Get EXIF data
router.get("/api/photos/:album/:filename/exif", async (req, res): Promise<void> => {
  await servePhotoEXIF(req, res, req.params.album, req.params.filename);
});

// Shared handler for video metadata
const serveVideoMetadata = async (req: Request, res: Response, albumName: string, filename: string): Promise<void> => {
  // Sanitize inputs to prevent path traversal
  const sanitizedAlbum = sanitizePath(albumName);
  const sanitizedFilename = isMediaPathPart(filename) ? filename : null;
  
  if (!sanitizedAlbum || !sanitizedFilename) {
    res.status(400).json({ error: "Invalid album or filename" });
    return;
  }

  // Ensure the filename has a video extension
  if (!/\.(mp4|mov|avi|mkv|webm)$/i.test(sanitizedFilename)) {
    res.status(400).json({ error: "Invalid video file" });
    return;
  }

  const access = getAlbumAccess(req, sanitizedAlbum, { video: sanitizedFilename });

  if (!access.exists) {
    res.status(404).json({ error: "Video not found" });
    return;
  }

  if (!access.allowed) {
    res.status(403).json({ error: "Access denied" });
    return;
  }

  try {
    const photosDir = req.app.get("photosDir");
    const filePath = mediaFile(photosDir, sanitizedAlbum, sanitizedFilename);
    
    // Check if file exists
    if (!filePath || getImageMetadata(sanitizedAlbum, sanitizedFilename)?.media_type !== 'video') {
      res.status(404).json({ error: "Video not found" });
      return;
    }

    // Use ffprobe to get video metadata
    const { getVideoMetadata } = await import('../utils/video-processor.js');
    const metadata = await getVideoMetadata(filePath);
    
    if (!metadata) {
      res.json({ message: "No video metadata found" });
      return;
    }
    
    res.json(metadata);
  } catch (err) {
    error(`[Albums] Failed to read video metadata for ${albumName}/${filename}:`, err);
    res.status(500).json({ error: "Failed to read video metadata" });
  }
};

// Get video metadata
router.get("/api/videos/:album/:filename/metadata", async (req, res): Promise<void> => {
  await serveVideoMetadata(req, res, req.params.album, req.params.filename);
});

export default router;
