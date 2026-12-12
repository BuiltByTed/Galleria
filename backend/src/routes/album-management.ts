/**
 * Album Management Routes
 * Authenticated routes for creating, deleting albums and managing photos
 */

import { Router, Request, Response, NextFunction } from "express";
import fs from "fs";
import path from "path";
import { fileURLToPath } from "url";
import { execFile } from "child_process";
import { promisify } from "util";
import multer from "multer";
import os from "os";
import crypto from "crypto";
import sharp from "sharp";
import pLimit from "p-limit";
import { DATA_DIR } from "../config.js";
import { csrfProtection } from "../security.js";
import { requireAdmin, requireManager } from '../auth/middleware.js';
import { sendNotificationToUser } from '../push-notifications.js';
import { translateNotification } from '../i18n-backend.js';
import { getActiveAdminIds } from '../database-users.js';
import { 
  deleteImageMetadata, 
  saveAlbum, 
  setAlbumShowOnHomepage,
  setAlbumVisibility,
  updateImageSortOrder,
  saveImageMetadata,
  moveImageMetadata,
  getImageMetadata,
  getImagesInAlbum,
  updateAlbumSortOrder,
  getAlbumState,
  getDatabase,
  setAlbumFolder,
  getFolderState,
  getAllFolders,
  renameAlbum
} from "../database.js";
import { processVideo, VideoProcessingProgress, videoInputOptions } from "../utils/video-processor.js";
import { assertMediaPaths, hasPosterCollision, isMediaFilename, isVideoFilename, removeMediaDiskAssets, videoPosterFilename } from "../utils/media-disk-cleanup.js";
import { MediaPosterConflictError, moveMediaDiskAssets } from "../utils/move-media-disk.js";
import { invalidateAlbumCache } from "./albums.js";
import { deleteManagedAlbums, moveAlbumToFolder } from "./folder-management.js";
import { generateStaticJSONFiles } from "./static-json.js";
import { generateHomepageHTML } from "./homepage-html.js";
import { broadcastOptimizationUpdate, queueOptimizationJob } from "./optimization-stream.js";
import OpenAI from "openai";
import { error, warn, info } from '../utils/logger.js';
import { rollbackRenamedPaths, type RenamedPath } from '../utils/rename-rollback.js';
import { publishUploadWithoutOverwrite } from '../utils/publish-upload.js';

const router = Router();
const execFileAsync = promisify(execFile);
// A batch can finish transferring much faster than FFmpeg can transcode it.
const queueVideoUpload = pLimit(2);

// Apply CSRF protection to all routes in this router
router.use(csrfProtection);

/**
 * Helper to send push notification to all admin users
 */
async function notifyAllAdmins(title: string, body: string, tag: string, notificationType?: any, variables?: Record<string, any>): Promise<void> {
  try {
    const admins = getActiveAdminIds();
    
    for (const adminId of admins) {
      const translatedTitle = await translateNotification(title, variables);
      const translatedBody = await translateNotification(body, variables);
      
      await sendNotificationToUser(adminId, {
        title: translatedTitle,
        body: translatedBody,
        icon: '/icon-192.png',
        badge: '/icon-192.png',
        tag,
        requireInteraction: false
      }, notificationType);
    }
  } catch (err) {
    error('[AlbumManagement] Failed to send admin notification:', err);
  }
}

async function regenerateAlbumVisibilityAssets(appRoot: string, logPrefix: string): Promise<void> {
  invalidateAlbumCache();
  info(`[${logPrefix}] Regenerating static JSON files...`);
  const result = await generateStaticJSONFiles(appRoot);
  if (result.success) {
    info(`[${logPrefix}] Static JSON regenerated (${result.albumCount} albums)`);
  } else {
    error(`[${logPrefix}] Failed to regenerate static JSON:`, result.error);
  }

  const htmlResult = await generateHomepageHTML(appRoot);
  if (htmlResult.success) {
    info(`[${logPrefix}] Homepage HTML regenerated`);
  } else {
    error(`[${logPrefix}] Failed to regenerate homepage HTML:`, htmlResult.error);
  }
}

/**
 * Track photo uploads for large batch detection
 */
interface UploadBatch {
  album: string;
  uploads: number[];
  notified: boolean;
}

const uploadBatches = new Map<string, UploadBatch>();
const LARGE_UPLOAD_THRESHOLD = 50; // 50 photos
const BATCH_WINDOW = 5 * 60 * 1000; // 5 minutes

// Clean up old upload tracking every 10 minutes
setInterval(() => {
  const now = Date.now();
  for (const [album, batch] of uploadBatches.entries()) {
    const lastUpload = batch.uploads[batch.uploads.length - 1] || 0;
    if (now - lastUpload > BATCH_WINDOW) {
      uploadBatches.delete(album);
    }
  }
}, 10 * 60 * 1000).unref();

/**
 * Track upload and send notification if batch threshold reached
 */
async function trackPhotoUpload(album: string, userName: string): Promise<void> {
  const now = Date.now();
  let batch = uploadBatches.get(album);
  
  if (!batch) {
    batch = { album, uploads: [], notified: false };
    uploadBatches.set(album, batch);
  }
  
  // Remove old uploads outside the time window
  batch.uploads = batch.uploads.filter(timestamp => now - timestamp < BATCH_WINDOW);
  
  if (batch.uploads.length === 0) batch.notified = false;

  // Add current upload
  batch.uploads.push(now);
  if (batch.uploads.length > LARGE_UPLOAD_THRESHOLD) batch.uploads.shift();
  
  // Send notification if threshold reached and not already notified
  if (batch.uploads.length >= LARGE_UPLOAD_THRESHOLD && !batch.notified) {
    batch.notified = true;
    
    try {
      await notifyAllAdmins(
        'notifications.backend.largePhotoUploadTitle',
        'notifications.backend.largePhotoUploadBody',
        'large-photo-upload',
        'largePhotoUpload',
        {
          uploadedBy: userName,
          photoCount: batch.uploads.length,
          albumName: album
        }
      );
      info(`[AlbumManagement] Large upload notification sent: ${batch.uploads.length} photos to ${album}`);
    } catch (err) {
      error('[AlbumManagement] Failed to send large upload notification:', err);
    }
  }
}

/**
 * Convert text to title case
 * Capitalizes first letter of each word, except for common small words (unless first/last)
 */
function toTitleCase(str: string): string {
  const smallWords = new Set([
    'a', 'an', 'and', 'as', 'at', 'but', 'by', 'for', 'in', 'of', 'on', 'or', 'the', 'to', 'with'
  ]);
  
  const words = str.split(' ');
  
  return words.map((word, index) => {
    // Always capitalize first and last word
    if (index === 0 || index === words.length - 1) {
      return word.charAt(0).toUpperCase() + word.slice(1).toLowerCase();
    }
    
    // Keep small words lowercase
    const lowerWord = word.toLowerCase();
    if (smallWords.has(lowerWord)) {
      return lowerWord;
    }
    
    // Capitalize other words
    return word.charAt(0).toUpperCase() + word.slice(1).toLowerCase();
  }).join(' ');
}

/**
 * Generate a title for an uploaded image without exposing the full original.
 */
async function generateAITitleForImageAsync(
  apiKey: string,
  album: string,
  filename: string,
  language: string = 'en'
): Promise<string | undefined> {
  const openai = new OpenAI({ apiKey });
  const thumbnail = path.join(DATA_DIR, 'optimized', 'thumbnail', album, filename);
  const metadata = getImageMetadata(album, filename);
  if (!metadata || metadata.title) return metadata?.title || undefined;

  // Send only a reduced, metadata-free thumbnail to the external title service.
  const imageBuffer = await sharp(thumbnail)
    .resize(512, 512, { fit: 'inside', withoutEnlargement: true })
    .jpeg({ quality: 80 })
    .toBuffer();
  const base64Image = imageBuffer.toString('base64');

  // Language names for prompt
  const languageNames: Record<string, string> = {
    en: 'English',
    ja: 'Japanese',
    es: 'Spanish',
    fr: 'French',
    de: 'German',
    it: 'Italian',
    pt: 'Portuguese',
    ru: 'Russian',
    zh: 'Chinese',
    ko: 'Korean',
    nl: 'Dutch',
    pl: 'Polish',
    tr: 'Turkish',
    sv: 'Swedish',
    no: 'Norwegian',
    ro: 'Romanian',
    vi: 'Vietnamese',
    id: 'Indonesian',
    tl: 'Tagalog'
  };

  const languageName = typeof language === 'string' && Object.prototype.hasOwnProperty.call(languageNames, language) ? languageNames[language] : 'English';
  const promptText = `Generate a concise, descriptive title for this image in ${languageName}. The title should be 3-8 words and capture the essence of the image. Output ONLY the title in ${languageName}, nothing else.`;

  const response = await openai.chat.completions.create({
    model: "gpt-4o-mini",
    messages: [
      {
        role: "user",
        content: [
          {
            type: "text",
            text: promptText
          },
          {
            type: "image_url",
            image_url: {
              url: `data:image/jpeg;base64,${base64Image}`,
              detail: "low"
            }
          }
        ]
      }
    ],
    max_tokens: 50
  });

  let title = response.choices[0]?.message?.content?.trim() || '';

  // Clean the title: remove quotes and convert to title case
  title = title.replace(/^["']|["']$/g, '');
  title = title.trim();
  title = toTitleCase(title);

  if (!title) throw new Error('Empty title');
  // A user may edit, move or delete the image while generation is running.
  const current = getImageMetadata(album, filename);
  if (!current || current.id !== metadata.id) return;
  if (current.title) return current.title;
  saveImageMetadata(album, filename, title, current.description);
  return title;
}

// Configure multer for file uploads
const upload = multer({
  storage: multer.diskStorage({
    destination: (req, file, cb) => {
      // Use temp directory for initial upload
      cb(null, os.tmpdir());
    },
    filename: (req, file, cb) => {
      // Unique temp name so concurrent same-originalname uploads never share a path.
      // Album destination still uses file.originalname via sanitizePhotoName.
      const ext = path.extname(file.originalname);
      cb(null, `${crypto.randomUUID()}${ext}`);
    }
  }),
  limits: {
    // No file size limit - allow uploads of any size
    fieldSize: 10 * 1024, // 10KB for field values (form data)
    fields: 10 // Maximum 10 non-file fields
  },
  fileFilter: (req, file, cb) => {
    // Allow image and video files
    if (file.mimetype.match(/^image\/(jpeg|jpg|png|gif|webp)$/) || file.mimetype.match(/^video\/(mp4|quicktime|x-msvideo|x-matroska|webm)$/)) {
      cb(null, true);
    } else {
      cb(new Error('Only image and video files are allowed'));
    }
  }
});

// Get the current directory path for ES modules
const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

/**
 * Sanitize album/photo name - allows letters, numbers, spaces, hyphens, and underscores
 */
const sanitizeName = (name: string): string | null => {
  if (typeof name !== "string" || name.length > 240 || name.includes("..") || name.includes("/") || name.includes("\\")) {
    return null;
  }
  // Allow alphanumeric characters, spaces, hyphens, and underscores
  if (!/^[a-zA-Z0-9 _-]+$/.test(name)) {
    return null;
  }
  return name.trim();
};

/**
 * Best-effort cleanup of a multer diskStorage temp file.
 * Safe to call when the path is missing or already unlinked.
 */
const unlinkTempUpload = (filePath: string | undefined | null): void => {
  if (!filePath) return;
  try {
    fs.unlinkSync(filePath);
  } catch {
    // Ignore cleanup errors (already moved/deleted, or race)
  }
};

/**
 * Sanitize photo/video filename by removing/replacing invalid characters
 * Converts to Title Case for consistency
 */
const sanitizePhotoName = (name: string): string | null => {
  if (!name) {
    return null;
  }
  
  // Block path traversal attempts
  if (name.includes("..") || name.includes("/") || name.includes("\\")) {
    return null;
  }
  
  // Extract extension
  const lastDotIndex = name.lastIndexOf('.');
  if (lastDotIndex === -1) {
    return null; // No extension
  }
  
  const extension = name.substring(lastDotIndex + 1).toLowerCase();
  const validExtensions = ['jpg', 'jpeg', 'png', 'gif', 'webp', 'mp4', 'mov', 'avi', 'mkv', 'webm'];
  
  if (!validExtensions.includes(extension)) {
    return null; // Invalid extension
  }
  
  let baseName = name.substring(0, lastDotIndex);
  
  // Replace special characters with spaces or remove them
  baseName = baseName
    .replace(/[&,]/g, ' and ') // & and , become "and"
    .replace(/[@#$%]/g, '') // Remove symbols
    .replace(/[()[\]]/g, '') // Remove brackets
    .replace(/[_-]/g, ' ') // Underscores and hyphens become spaces
    .replace(/[^a-zA-Z0-9 ]/g, '') // Remove any other special chars
    .replace(/\s+/g, ' ') // Collapse multiple spaces
    .trim();
  
  if (!baseName) {
    return null; // Nothing left after sanitization
  }
  
  // Convert to Title Case
  baseName = baseName
    .split(' ')
    .map(word => word.charAt(0).toUpperCase() + word.slice(1).toLowerCase())
    .join(' ');
  
  return `${baseName.slice(0, 230).trimEnd()}.${extension}`;
};

function isInPrivateFolder(album: string): boolean {
  const folderId = getAlbumState(album)?.folder_id;
  return folderId != null &&
    !getDatabase().prepare('SELECT 1 FROM album_folders WHERE id = ? AND published = 1').get(folderId);
}

// These names map to generated files, not individual album listings.
const reservedAlbumNames = new Set(['homepage', 'albums-list', '_metadata']);

/**
 * Create a new album
 */
router.post("/", requireManager, async (req: Request, res: Response): Promise<void> => {
  try {
    const { name, folder_id } = req.body ?? {};
    
    if (!name) {
      res.status(400).json({ error: 'Album name is required' });
      return;
    }

    const sanitizedName = sanitizeName(name);
    if (!sanitizedName) {
      res.status(400).json({ error: 'Invalid album name. Use only letters, numbers, spaces, hyphens, and underscores.' });
      return;
    }

    if (reservedAlbumNames.has(sanitizedName.toLowerCase())) {
      res.status(400).json({ 
        error: 'RESERVED_NAME',
        message: 'This album name is reserved for generated gallery data.'
      });
      return;
    }

    const photosDir = req.app.get("photosDir");
    const albumPath = path.join(photosDir, sanitizedName);

    if (fs.existsSync(albumPath) || getAlbumState(sanitizedName)) {
      res.status(409).json({ error: 'Album already exists' });
      return;
    }

    const db = getDatabase();
    if (folder_id != null && (!Number.isSafeInteger(folder_id) ||
        !db.prepare('SELECT 1 FROM album_folders WHERE id = ?').get(folder_id))) {
      res.status(400).json({ error: 'Invalid folder' });
      return;
    }

    fs.mkdirSync(photosDir, { recursive: true });
    fs.mkdirSync(albumPath);
    try {
      db.transaction(() => {
        saveAlbum(sanitizedName, false);
        if (folder_id != null && !setAlbumFolder(sanitizedName, folder_id)) {
          throw new Error('Failed to assign album to folder');
        }
      })();
    } catch (err) {
      // Only remove the empty directory we created.
      fs.rmdirSync(albumPath);
      throw err;
    }
    info(`Created unpublished album: ${sanitizedName}`);

    // Send push notification to all admins
    await notifyAllAdmins(
      'notifications.backend.albumCreatedTitle',
      'notifications.backend.albumCreatedBody',
      'album-created',
      'albumCreated',
      {
        albumName: sanitizedName,
        createdBy: (req.user as any).name || (req.user as any).email
      }
    ).catch(err => error('[AlbumManagement] Failed to send album creation notification:', err));

    // Regenerate static JSON files
    const appRoot = req.app.get('appRoot');
    await generateStaticJSONFiles(appRoot);

    res.json({ success: true, album: sanitizedName });
  } catch (err) {
    error('[AlbumManagement] Failed to create album:', err);
    res.status(500).json({ error: 'Failed to create album' });
  }
});

/**
 * Rename an album (FS first, then DB; roll back FS if DB fails or a later FS rename throws).
 * Shared by PUT and PATCH so the live API surface cannot diverge into a
 * DB-first path with no rollback (see ticket #2746).
 */
async function handleRenameAlbum(req: Request, res: Response): Promise<void> {
  // Track successful renames so mid-sequence FS failures can reverse prior moves
  // (photos/ can succeed while optimized/ or video/ throws — see ticket #3337).
  const renamedPaths: RenamedPath[] = [];
  let dbUpdated = false;

  try {
    const { album } = req.params;
    const { newName } = req.body ?? {};
    
    const sanitizedOldName = sanitizeName(album);
    if (!sanitizedOldName) {
      res.status(400).json({ errorCode: 'INVALID_ALBUM_NAME', error: 'Invalid album name' });
      return;
    }
    
    if (!newName || typeof newName !== 'string') {
      res.status(400).json({ errorCode: 'NAME_REQUIRED', error: 'New name is required' });
      return;
    }
    
    const sanitizedNewName = sanitizeName(newName);
    if (!sanitizedNewName) {
      res.status(400).json({ errorCode: 'INVALID_NEW_NAME', error: 'Invalid new album name' });
      return;
    }
    
    if (reservedAlbumNames.has(sanitizedNewName.toLowerCase())) {
      res.status(400).json({ errorCode: 'RESERVED_NAME', error: 'This album name is reserved' });
      return;
    }

    if (sanitizedOldName === sanitizedNewName) {
      res.status(400).json({ errorCode: 'NAME_UNCHANGED', error: 'New name is the same as old name' });
      return;
    }
    
    const photosDir = req.app.get("photosDir");
    const optimizedDir = req.app.get("optimizedDir");
    
    const oldAlbumPath = path.join(photosDir, sanitizedOldName);
    const newAlbumPath = path.join(photosDir, sanitizedNewName);
    
    // Check if old album exists
    if (!fs.lstatSync(oldAlbumPath, { throwIfNoEntry: false })?.isDirectory()) {
      res.status(404).json({ errorCode: 'ALBUM_NOT_FOUND', error: 'Album not found' });
      return;
    }
    
    // Check if new name already exists
    if (fs.existsSync(newAlbumPath) || getAlbumState(sanitizedNewName)) {
      res.status(409).json({ errorCode: 'ALBUM_EXISTS', error: 'An album with that name already exists' });
      return;
    }
    
    // Rename photos directory first — if this fails, DB is untouched
    fs.renameSync(oldAlbumPath, newAlbumPath);
    renamedPaths.push({ from: oldAlbumPath, to: newAlbumPath });
    info(`[AlbumManagement] Renamed photos directory: ${sanitizedOldName} → ${sanitizedNewName}`);
    
    // Rename optimized directories
    for (const dir of ['thumbnail', 'modal', 'download'] as const) {
      const oldOptimizedPath = path.join(optimizedDir, dir, sanitizedOldName);
      const newOptimizedPath = path.join(optimizedDir, dir, sanitizedNewName);
      if (fs.existsSync(oldOptimizedPath)) {
        fs.renameSync(oldOptimizedPath, newOptimizedPath);
        renamedPaths.push({ from: oldOptimizedPath, to: newOptimizedPath });
      }
    }
    
    // Rename video directory if it exists
    const videoDir = req.app.get("videoDir");
    if (videoDir) {
      const oldVideoPath = path.join(videoDir, sanitizedOldName);
      const newVideoPath = path.join(videoDir, sanitizedNewName);
      if (fs.existsSync(oldVideoPath)) {
        fs.renameSync(oldVideoPath, newVideoPath);
        renamedPaths.push({ from: oldVideoPath, to: newVideoPath });
        info(`[AlbumManagement] Renamed video directory: ${sanitizedOldName} → ${sanitizedNewName}`);
      }
    }
    
    // Update database after FS; roll FS back if DB fails
    const success = renameAlbum(sanitizedOldName, sanitizedNewName);
    if (!success) {
      rollbackRenamedPaths(renamedPaths);
      res.status(500).json({ errorCode: 'DATABASE_UPDATE_FAILED', error: 'Failed to update database' });
      return;
    }
    dbUpdated = true;
    
    info(`[AlbumManagement] Renamed album in database: ${sanitizedOldName} → ${sanitizedNewName}`);
    
    await regenerateAlbumVisibilityAssets(req.app.get('appRoot'), 'Rename');

    res.json({ success: true, newName: sanitizedNewName });
  } catch (err) {
    // Only reverse FS when DB still has the old name — never after a successful renameAlbum.
    if (!dbUpdated && renamedPaths.length > 0) {
      warn('[AlbumManagement] Rolling back FS renames after mid-sequence failure');
      rollbackRenamedPaths(renamedPaths);
    }
    error('[AlbumManagement] Failed to rename album:', err);
    res.status(500).json({ errorCode: 'RENAME_FAILED', error: 'Failed to rename album' });
  }
}

router.put("/:album/rename", requireManager, handleRenameAlbum);
router.patch("/:album/rename", requireManager, handleRenameAlbum);

/**
 * Delete an album and all its photos
 */
router.delete("/:album", requireManager, async (req: Request, res: Response): Promise<void> => {
  try {
    const { album } = req.params;
    
    const sanitizedAlbum = sanitizeName(album);
    if (!sanitizedAlbum) {
      res.status(400).json({ error: 'Invalid album name' });
      return;
    }

    if (!getAlbumState(sanitizedAlbum)) {
      res.status(404).json({ error: 'Album not found' });
      return;
    }

    deleteManagedAlbums([{ name: sanitizedAlbum }], {
      photosDir: req.app.get('photosDir'),
      optimizedDir: req.app.get('optimizedDir'),
      videoDir: req.app.get('videoDir'),
    });
    await regenerateAlbumVisibilityAssets(req.app.get('appRoot'), 'DeleteAlbum');

    // Send push notification to all admins
    await notifyAllAdmins(
      'notifications.backend.albumDeletedTitle',
      'notifications.backend.albumDeletedBody',
      'album-deleted',
      'albumDeleted',
      {
        albumName: sanitizedAlbum,
        deletedBy: (req.user as any).name || (req.user as any).email
      }
    ).catch(err => error('[AlbumManagement] Failed to send album deletion notification:', err));

    res.json({ success: true });
  } catch (err) {
    error('[AlbumManagement] Failed to delete album:', err);
    res.status(500).json({ error: 'Failed to delete album' });
  }
});

/**
 * Delete a photo from an album
 */
router.delete("/:album/photos/:photo", requireManager, async (req: Request, res: Response): Promise<void> => {
  try {
    const { album, photo } = req.params;
    
    const sanitizedAlbum = sanitizeName(album);
    const sanitizedPhoto = isMediaFilename(photo) ? photo : null;
    
    if (!sanitizedAlbum || !sanitizedPhoto) {
      res.status(400).json({ error: 'Invalid album or photo name' });
      return;
    }

    const photosDir = req.app.get("photosDir");
    const optimizedDir = req.app.get("optimizedDir");
    const videoDir = req.app.get("videoDir") as string | undefined;
    
    const photoPath = path.join(photosDir, sanitizedAlbum, sanitizedPhoto);
    
    if (!fs.existsSync(photoPath)) {
      res.status(404).json({ error: 'Photo not found' });
      return;
    }

    const diskCleanup = getDatabase().transaction(() => {
      deleteImageMetadata(sanitizedAlbum, sanitizedPhoto);
      return removeMediaDiskAssets({
        photosDir,
        optimizedDir,
        videoDir,
        album: sanitizedAlbum,
        filename: sanitizedPhoto,
      });
    })();
    if (diskCleanup.hlsRemoved) {
      info(`[AlbumManagement] Removed HLS assets for video: ${sanitizedAlbum}/${sanitizedPhoto}`);
    }
    if (diskCleanup.posterRemoved.length > 0) {
      info(`[AlbumManagement] Removed video posters: ${diskCleanup.posterRemoved.join(', ')}`);
    }

    // Invalidate cache for this album
    invalidateAlbumCache(sanitizedAlbum);

    // Regenerate static JSON files
    const appRoot = req.app.get('appRoot');
    await generateStaticJSONFiles(appRoot);
    
    // Check if this album is on homepage and regenerate homepage HTML if needed
    const albumState = getAlbumState(sanitizedAlbum);
    if (albumState?.show_on_homepage) {
      info(`[AlbumManagement] Photo deleted from homepage album - regenerating homepage HTML`);
      await generateHomepageHTML(appRoot);
    }

    res.json({ success: true });
  } catch (err) {
    error('[AlbumManagement] Failed to delete photo:', err);
    res.status(500).json({ error: 'Failed to delete photo' });
  }
});

/**
 * Move a photo/video to another album (original + optimized + video assets).
 * Preserves title/description; appends to destination sort order.
 */
router.post("/:album/photos/:photo/move", requireManager, async (req: Request, res: Response): Promise<void> => {
  try {
    const { album, photo } = req.params;
    const destinationAlbumRaw =
      typeof req.body?.destinationAlbum === "string"
        ? req.body.destinationAlbum
        : typeof req.body?.targetAlbum === "string"
          ? req.body.targetAlbum
          : "";

    const sanitizedSourceAlbum = sanitizeName(album);
    const sanitizedDestAlbum = sanitizeName(destinationAlbumRaw);
    const sanitizedPhoto = isMediaFilename(photo) ? photo : null;

    if (!sanitizedSourceAlbum || !sanitizedDestAlbum || !sanitizedPhoto) {
      res.status(400).json({ error: "Invalid album or photo name" });
      return;
    }

    if (sanitizedSourceAlbum === sanitizedDestAlbum) {
      res.status(400).json({ error: "Source and destination albums are the same" });
      return;
    }

    const photosDir = req.app.get("photosDir") as string;
    const optimizedDir = req.app.get("optimizedDir") as string;
    const videoDir = req.app.get("videoDir") as string | undefined;

    const sourcePath = path.join(photosDir, sanitizedSourceAlbum, sanitizedPhoto);
    if (!fs.existsSync(sourcePath)) {
      res.status(404).json({ error: "Photo not found" });
      return;
    }

    const destAlbumPath = path.join(photosDir, sanitizedDestAlbum);
    const destination = getAlbumState(sanitizedDestAlbum);
    if (!destination) {
      res.status(404).json({ error: "Destination album not found" });
      return;
    }
    const expectedPublished = req.body?.expectedPublished;
    if (expectedPublished !== undefined && typeof expectedPublished !== "boolean") {
      res.status(400).json({ error: "Expected published state must be a boolean" });
      return;
    }
    if (expectedPublished !== undefined && expectedPublished !== destination.published) {
      res.status(409).json({
        error: "Destination album visibility changed. Refresh before moving the photo.",
        code: "DESTINATION_VISIBILITY_CHANGED",
      });
      return;
    }
    if (!fs.existsSync(destAlbumPath)) fs.mkdirSync(destAlbumPath, { recursive: true });

    const destPath = path.join(destAlbumPath, sanitizedPhoto);
    if (fs.existsSync(destPath) || getImageMetadata(sanitizedDestAlbum, sanitizedPhoto)) {
      res.status(409).json({
        error: "A photo with this filename already exists in the destination album",
        code: "DESTINATION_EXISTS",
      });
      return;
    }

    // Disk first (with internal rollback on failure)
    const sourceMeta = getImageMetadata(sanitizedSourceAlbum, sanitizedPhoto);
    const diskResult = moveMediaDiskAssets({
      photosDir,
      optimizedDir,
      videoDir,
      fromAlbum: sanitizedSourceAlbum,
      toAlbum: sanitizedDestAlbum,
      filename: sanitizedPhoto,
    });

    // A failed INSERT must roll back the same paths as a failed UPDATE.
    try {
      if (sourceMeta) {
        if (!moveImageMetadata(sanitizedSourceAlbum, sanitizedDestAlbum, sanitizedPhoto)) {
          rollbackRenamedPaths(diskResult.movedPaths);
          res.status(409).json({
            error: "Failed to update metadata for destination album",
            code: "METADATA_MOVE_FAILED",
          });
          return;
        }
      } else {
        const mediaType = isVideoFilename(sanitizedPhoto) ? "video" : "photo";
        saveImageMetadata(sanitizedDestAlbum, sanitizedPhoto, null, null, mediaType);
      }
    } catch (err) {
      rollbackRenamedPaths(diskResult.movedPaths);
      throw err;
    }

    invalidateAlbumCache(sanitizedSourceAlbum);
    invalidateAlbumCache(sanitizedDestAlbum);

    const appRoot = req.app.get("appRoot");
    await generateStaticJSONFiles(appRoot);

    const sourceState = getAlbumState(sanitizedSourceAlbum);
    const destState = getAlbumState(sanitizedDestAlbum);
    if (sourceState?.show_on_homepage || destState?.show_on_homepage) {
      info(
        `[AlbumManagement] Photo moved involving homepage album - regenerating homepage HTML`
      );
      await generateHomepageHTML(appRoot);
    }

    info(
      `[AlbumManagement] Moved photo ${sanitizedPhoto}: ${sanitizedSourceAlbum} → ${sanitizedDestAlbum}` +
        (diskResult.hlsMoved ? " (with HLS)" : "")
    );

    res.json({
      success: true,
      sourceAlbum: sanitizedSourceAlbum,
      destinationAlbum: sanitizedDestAlbum,
      filename: sanitizedPhoto,
    });
  } catch (err) {
    if (err instanceof MediaPosterConflictError) {
      res.status(409).json({ error: err.message, code: 'POSTER_CONFLICT' });
      return;
    }
    error("[AlbumManagement] Failed to move photo:", err);
    res.status(500).json({ error: "Failed to move photo" });
  }
});

/**
 * Upload a single photo or video to an album with SSE progress updates
 */
router.post("/:album/upload", requireManager, (req: Request, res: Response, next: NextFunction) => {
  // Handle Multer errors before the upload middleware
  upload.single('photo')(req, res, (err: any) => {
    if (err) {
      // Multer errors are client errors (400), not server errors (500)
      if (err.code === 'LIMIT_FILE_SIZE') {
        // This should never happen since we removed the file size limit
        error(`[Upload] File too large (unexpected): ${req.file?.originalname || 'unknown'}`);
        return res.status(400).json({ 
          error: `File upload error: ${err.message}`,
          code: 'LIMIT_FILE_SIZE'
        });
      }
      if (err.code === 'LIMIT_FIELD_COUNT' || err.code === 'LIMIT_FIELD_VALUE' || err.code === 'LIMIT_FIELD_KEY') {
        error(`[Upload] Form field error: ${err.message}`);
        return res.status(400).json({ 
          error: 'Invalid form data',
          code: err.code
        });
      }
      // Other Multer errors
      error(`[Upload] Multer error: ${err.message}`);
      return res.status(400).json({ 
        error: err.message || 'File upload error',
        code: err.code
      });
    }
    next();
  });
}, async (req: Request, res: Response): Promise<void> => {
  try {
    const { album } = req.params;
    const { language = 'en' } = req.body ?? {};
    
    const sanitizedAlbum = sanitizeName(album);
    if (!sanitizedAlbum) {
      // Multer may already have written the file to os.tmpdir()
      unlinkTempUpload(req.file?.path);
      res.status(400).json({ error: 'Invalid album name' });
      return;
    }

    const file = req.file as Express.Multer.File;
    if (!file) {
      res.status(400).json({ error: 'No file uploaded' });
      return;
    }

    // SECURITY: Sanitize filename to prevent path traversal attacks
    const preferredFilename = sanitizePhotoName(file.originalname);
    if (!preferredFilename || isVideoFilename(preferredFilename) !== file.mimetype.startsWith('video/')) {
      unlinkTempUpload(file.path);
      res.status(400).json({ error: 'Invalid filename. Use only alphanumeric characters, spaces, hyphens, underscores, and valid image/video extensions.' });
      return;
    }

    const photosDir = req.app.get("photosDir");
    const albumPath = path.join(photosDir, sanitizedAlbum);
    
    if (!getAlbumState(sanitizedAlbum) ||
        !fs.lstatSync(albumPath, { throwIfNoEntry: false })?.isDirectory()) {
      unlinkTempUpload(file.path);
      res.status(404).json({ error: 'Album not found' });
      return;
    }

    assertMediaPaths({
      photosDir,
      optimizedDir: req.app.get('optimizedDir'),
      videoDir: req.app.get('videoDir'),
      album: sanitizedAlbum,
      filename: preferredFilename,
    });
    const isVideo = isVideoFilename(preferredFilename);
    const mediaType = isVideo ? 'video' : 'photo';
    const stagingDir = path.join(
      albumPath,
      `.galleria-upload-${crypto.randomUUID()}`
    );
    const stagingPath = path.join(
      stagingDir,
      `staged${path.extname(preferredFilename)}`
    );

    let publishedUpload: Awaited<ReturnType<typeof publishUploadWithoutOverwrite>>;
    try {
      await fs.promises.mkdir(stagingDir);

      if (isVideo) {
        // Copy into the album filesystem before atomically publishing the final name.
        await fs.promises.copyFile(
          file.path,
          stagingPath,
          fs.constants.COPYFILE_EXCL
        );
      } else {
        // Abort the actual operation on timeout, not just its JS wrapper.
        await sharp(file.path).timeout({ seconds: 120 }).rotate().toFile(stagingPath);
      }

      publishedUpload = await publishUploadWithoutOverwrite(
        stagingPath,
        albumPath,
        preferredFilename
      );
    } catch (err: any) {
      const action = isVideo ? 'move video' : 'process';
      error(`[Upload] Failed to ${action} ${file.originalname}:`, err.message);
      res.status(500).json({ error: 'Failed to save upload' });
      return;
    } finally {
      unlinkTempUpload(stagingPath);
      try {
        fs.rmdirSync(stagingDir);
      } catch {
        // Directory may already be gone.
      }
      unlinkTempUpload(file.path);
    }

    const { filename: sanitizedFilename, destPath } = publishedUpload;

    // Track photo upload for large batch detection (photos only, not videos)
    if (!isVideo) {
      const userName = (req.user as any).name || (req.user as any).email;
      trackPhotoUpload(sanitizedAlbum, userName).catch(err => {
        error('[AlbumManagement] Failed to track photo upload:', err);
      });
    }

    const projectRoot = path.resolve(__dirname, '../../../');
    const jobId = `${sanitizedAlbum}/${sanitizedFilename}:${crypto.randomUUID()}`;
    const publishedFile = fs.statSync(destPath);
    const assertOriginalUnchanged = () => {
      // A queued job must not recreate metadata after deletion, rename or replacement.
      const current = fs.lstatSync(destPath, { throwIfNoEntry: false });
      if (!current || current.ino !== publishedFile.ino || current.dev !== publishedFile.dev) {
        throw new Error('Original file changed while processing');
      }
    };
    const saveProcessedMedia = () => {
      assertOriginalUnchanged();
      if (!getImageMetadata(sanitizedAlbum, sanitizedFilename)) {
        saveImageMetadata(sanitizedAlbum, sanitizedFilename, null, null, mediaType);
      }
      invalidateAlbumCache(sanitizedAlbum);
    };
    const appRoot = req.app.get('appRoot');
    const refreshAfterUpload = async () => {
      try {
        await generateStaticJSONFiles(appRoot);
        if (getAlbumState(sanitizedAlbum)?.show_on_homepage) {
          await generateHomepageHTML(appRoot);
        }
      } catch (err) {
        error('[AlbumManagement] Failed to refresh gallery after upload:', err);
      }
    };
    res.json({ success: true, filename: sanitizedFilename, mediaType, jobId });

    if (isVideo) {
      broadcastOptimizationUpdate(jobId, {
        album: sanitizedAlbum,
        filename: sanitizedFilename,
        progress: 0,
        state: 'queued',
      });
      // Process video: rotation, HLS encoding, thumbnails
      void queueVideoUpload(async () => {
        try {
          assertOriginalUnchanged();
          await processVideo(
            destPath,
            sanitizedAlbum,
            sanitizedFilename,
            DATA_DIR,
            (update: VideoProcessingProgress) => {
              broadcastOptimizationUpdate(jobId, {
                album: sanitizedAlbum,
                filename: sanitizedFilename,
                progress: update.progress,
                state: update.stage,
                message: update.message
              });
            }
          );

          // Add video to database
          saveProcessedMedia();

          broadcastOptimizationUpdate(jobId, {
            album: sanitizedAlbum,
            filename: sanitizedFilename,
            progress: 100,
            state: 'complete'
          });

          await refreshAfterUpload();
        } catch (err: any) {
          error('[AlbumManagement] Video processing failed:', err);
          broadcastOptimizationUpdate(jobId, {
            album: sanitizedAlbum,
            filename: sanitizedFilename,
            progress: 0,
            state: 'error',
            error: 'Video processing failed'
          });
        }
      });
    } else {
      // Queue the image optimization job.
      const scriptPath = path.join(projectRoot, 'scripts', 'optimize_new_image.js');

      if (fs.existsSync(scriptPath)) {
        queueOptimizationJob(
          jobId,
          sanitizedAlbum,
          sanitizedFilename,
          scriptPath,
          projectRoot,
          // onProgress callback
          (progress: number) => {
            broadcastOptimizationUpdate(jobId, {
              album: sanitizedAlbum,
              filename: sanitizedFilename,
              progress,
              state: 'optimizing'
            });
          },
          // onComplete callback
          async () => {
            saveProcessedMedia();
            let title: string | undefined;
            let titleError: string | undefined;
            // Check if auto-generate AI titles is enabled (only for photos)
            try {
              const configPath = path.join(DATA_DIR, 'config.json');
              const configData = fs.readFileSync(configPath, 'utf8');
              const config = JSON.parse(configData);
              
              if (config.ai?.autoGenerateTitlesOnUpload && config.openai?.apiKey) {
                broadcastOptimizationUpdate(jobId, {
                  album: sanitizedAlbum,
                  filename: sanitizedFilename,
                  progress: 100,
                  state: 'generating-title'
                });
                
                title = await generateAITitleForImageAsync(
                  config.openai.apiKey,
                  sanitizedAlbum,
                  sanitizedFilename,
                  language
                );
              }
            } catch (err) {
              titleError = 'AI title generation failed';
              warn('[AlbumManagement] AI title generation failed');
            }

            broadcastOptimizationUpdate(jobId, {
              album: sanitizedAlbum,
              filename: sanitizedFilename,
              progress: 100,
              state: 'complete',
              title,
              error: titleError,
            });
            if (title) {
              invalidateAlbumCache(sanitizedAlbum);
            }

            await refreshAfterUpload();
          },
          // onError callback
          (error: string) => {
            broadcastOptimizationUpdate(jobId, {
              album: sanitizedAlbum,
              filename: sanitizedFilename,
              progress: 0,
              state: 'error',
              error
            });
          }
        );
      } else {
        broadcastOptimizationUpdate(jobId, {
          album: sanitizedAlbum,
          filename: sanitizedFilename,
          progress: 0,
          state: 'error',
          error: 'Optimization script not found'
        });
      }
    }
  } catch (err) {
    // Drop multer temp file on any unexpected failure path
    unlinkTempUpload(req.file?.path);
    error('[AlbumManagement] Failed to upload file:', err);
    if (!res.headersSent) res.status(500).json({ error: 'Failed to upload file' });
  }
});

/**
 * Toggle album published state
 */
router.patch("/:album/publish", requireManager, async (req: Request, res: Response): Promise<void> => {
  try {
    const { album } = req.params;
    const { published } = req.body ?? {};
    
    const sanitizedAlbum = sanitizeName(album);
    if (!sanitizedAlbum) {
      res.status(400).json({ error: 'Invalid album name' });
      return;
    }

    if (typeof published !== 'boolean') {
      res.status(400).json({ error: 'Published state must be a boolean' });
      return;
    }

    const photosDir = req.app.get("photosDir");
    const albumPath = path.join(photosDir, sanitizedAlbum);
    
    if (!fs.lstatSync(albumPath, { throwIfNoEntry: false })?.isDirectory()) {
      res.status(404).json({ error: 'Album not found' });
      return;
    }

    if (published && isInPrivateFolder(sanitizedAlbum)) {
      res.status(409).json({ error: 'Publish the containing folder first' });
      return;
    }
    // Update or create album state
    saveAlbum(sanitizedAlbum, published);
    info(`[AlbumManagement] Set album "${sanitizedAlbum}" published state to: ${published}`);
    
    // Verify the state was saved correctly
    const albumState = getAlbumState(sanitizedAlbum);
    if (!albumState) {
      error(`[AlbumManagement] Failed to save album state for "${sanitizedAlbum}"`);
      res.status(500).json({ error: 'Failed to save album state' });
      return;
    }
    await regenerateAlbumVisibilityAssets(req.app.get('appRoot'), 'Publish');

    // Send push notification to all admins
    const userName = (req.user as any).name || (req.user as any).email;
    if (published) {
      await notifyAllAdmins(
        'notifications.backend.albumPublishedTitle',
        'notifications.backend.albumPublishedBody',
        'album-published',
        'albumPublished',
        {
          albumName: sanitizedAlbum,
          publishedBy: userName
        }
      ).catch(err => error('[AlbumManagement] Failed to send album publish notification:', err));
    } else {
      await notifyAllAdmins(
        'notifications.backend.albumUnpublishedTitle',
        'notifications.backend.albumUnpublishedBody',
        'album-unpublished',
        'albumUnpublished',
        {
          albumName: sanitizedAlbum,
          unpublishedBy: userName
        }
      ).catch(err => error('[AlbumManagement] Failed to send album unpublish notification:', err));
    }

    res.json({ 
      success: true, 
      album: sanitizedAlbum,
      published 
    });
  } catch (err) {
    error('[AlbumManagement] Failed to update album published state:', err);
    res.status(500).json({ error: 'Failed to update album published state' });
  }
});

/**
 * Update album visibility settings
 */
router.patch("/:album/visibility", requireManager, async (req: Request, res: Response): Promise<void> => {
  try {
    const { album } = req.params;
    const { published, showOnHomepage, downloadsEnabled } = req.body ?? {};

    const sanitizedAlbum = sanitizeName(album);
    if (!sanitizedAlbum) {
      res.status(400).json({ error: 'Invalid album name' });
      return;
    }

    if (typeof published !== 'boolean') {
      res.status(400).json({ error: 'Published state must be a boolean' });
      return;
    }

    if (typeof showOnHomepage !== 'boolean') {
      res.status(400).json({ error: 'Show on homepage state must be a boolean' });
      return;
    }

    if (typeof downloadsEnabled !== 'boolean') {
      res.status(400).json({ error: 'Downloads enabled state must be a boolean' });
      return;
    }

    const photosDir = req.app.get("photosDir");
    const albumPath = path.join(photosDir, sanitizedAlbum);

    if (!fs.lstatSync(albumPath, { throwIfNoEntry: false })?.isDirectory()) {
      res.status(404).json({ error: 'Album not found' });
      return;
    }

    if (published && isInPrivateFolder(sanitizedAlbum)) {
      res.status(409).json({ error: 'Publish the containing folder first' });
      return;
    }

    let albumState = getAlbumState(sanitizedAlbum);
    if (!albumState) {
      saveAlbum(sanitizedAlbum, published);
      albumState = getAlbumState(sanitizedAlbum);
    }

    if (!albumState) {
      res.status(404).json({ error: 'Album not found in database' });
      return;
    }

    const normalizedShowOnHomepage = published ? showOnHomepage : false;
    const changed =
      albumState.published !== published ||
      albumState.show_on_homepage !== normalizedShowOnHomepage ||
      albumState.downloads_enabled !== downloadsEnabled;

    const success = setAlbumVisibility(sanitizedAlbum, {
      published,
      show_on_homepage: normalizedShowOnHomepage,
      downloads_enabled: downloadsEnabled
    });

    if (!success) {
      error(`[AlbumManagement] Failed to update visibility for "${sanitizedAlbum}"`);
      res.status(500).json({ error: 'Failed to update album visibility' });
      return;
    }

    info(
      `[AlbumManagement] Set album "${sanitizedAlbum}" visibility: ` +
      `published=${published}, show_on_homepage=${normalizedShowOnHomepage}, downloads_enabled=${downloadsEnabled}`
    );

    const userName = (req.user as any).name || (req.user as any).email;

    if (changed) {
      await regenerateAlbumVisibilityAssets(req.app.get('appRoot'), 'Visibility');
    }

    if (albumState.published !== published) {
      if (published) {
        await notifyAllAdmins(
          'notifications.backend.albumPublishedTitle',
          'notifications.backend.albumPublishedBody',
          'album-published',
          'albumPublished',
          {
            albumName: sanitizedAlbum,
            publishedBy: userName
          }
        ).catch(err => error('[AlbumManagement] Failed to send album publish notification:', err));
      } else {
        await notifyAllAdmins(
          'notifications.backend.albumUnpublishedTitle',
          'notifications.backend.albumUnpublishedBody',
          'album-unpublished',
          'albumUnpublished',
          {
            albumName: sanitizedAlbum,
            unpublishedBy: userName
          }
        ).catch(err => error('[AlbumManagement] Failed to send album unpublish notification:', err));
      }
    }

    if (albumState.show_on_homepage !== normalizedShowOnHomepage) {
      const action = normalizedShowOnHomepage ? 'added' : 'removed';
      const preposition = normalizedShowOnHomepage ? 'to' : 'from';
      await notifyAllAdmins(
        'notifications.backend.homepageUpdatedTitle',
        'notifications.backend.homepageUpdatedBody',
        'homepage-updated',
        'homepageUpdated',
        {
          updatedBy: userName,
          albumName: sanitizedAlbum,
          action,
          preposition
        }
      ).catch(err => error('[AlbumManagement] Failed to send homepage update notification:', err));
    }

    res.json({
      success: true,
      album: sanitizedAlbum,
      published,
      showOnHomepage: normalizedShowOnHomepage,
      downloadsEnabled
    });
  } catch (err) {
    error('[AlbumManagement] Failed to update album visibility:', err);
    res.status(500).json({ error: 'Failed to update album visibility' });
  }
});

/**
 * Toggle album show_on_homepage state
 */
router.patch("/:album/show-on-homepage", requireManager, async (req: Request, res: Response): Promise<void> => {
  try {
    const { album } = req.params;
    const { showOnHomepage } = req.body ?? {};
    
    const sanitizedAlbum = sanitizeName(album);
    if (!sanitizedAlbum) {
      res.status(400).json({ error: 'Invalid album name' });
      return;
    }

    if (typeof showOnHomepage !== 'boolean') {
      res.status(400).json({ error: 'Show on homepage state must be a boolean' });
      return;
    }

    const photosDir = req.app.get("photosDir");
    const albumPath = path.join(photosDir, sanitizedAlbum);
    
    if (!fs.lstatSync(albumPath, { throwIfNoEntry: false })?.isDirectory()) {
      res.status(404).json({ error: 'Album not found' });
      return;
    }

    // Check if album is published
    const albumState = getAlbumState(sanitizedAlbum);
    if (!albumState) {
      res.status(404).json({ error: 'Album not found in database' });
      return;
    }

    if (!albumState.published) {
      res.status(400).json({ error: 'Cannot set homepage visibility for unpublished album' });
      return;
    }

    // Update show_on_homepage state
    const success = setAlbumShowOnHomepage(sanitizedAlbum, showOnHomepage);
    if (!success) {
      error(`[AlbumManagement] Failed to update show_on_homepage for "${sanitizedAlbum}"`);
      res.status(500).json({ error: 'Failed to update show on homepage state' });
      return;
    }
    
    await regenerateAlbumVisibilityAssets(req.app.get('appRoot'), 'Homepage');

    // Send push notification to all admins
    const userName = (req.user as any).name || (req.user as any).email;
    const action = showOnHomepage ? 'added' : 'removed';
    const preposition = showOnHomepage ? 'to' : 'from';
    await notifyAllAdmins(
      'notifications.backend.homepageUpdatedTitle',
      'notifications.backend.homepageUpdatedBody',
      'homepage-updated',
      'homepageUpdated',
      {
        updatedBy: userName,
        albumName: sanitizedAlbum,
        action,
        preposition
      }
    ).catch(err => error('[AlbumManagement] Failed to send homepage update notification:', err));

    res.json({ 
      success: true, 
      album: sanitizedAlbum,
      showOnHomepage 
    });
  } catch (err) {
    error('[AlbumManagement] Failed to update album show_on_homepage state:', err);
    res.status(500).json({ error: 'Failed to update album show on homepage state' });
  }
});

/**
 * Trigger optimization for a single album
 */
router.post("/:album/optimize", requireAdmin, async (req: Request, res: Response): Promise<void> => {
  try {
    const { album } = req.params;
    
    const sanitizedAlbum = sanitizeName(album);
    if (!sanitizedAlbum) {
      res.status(400).json({ error: 'Invalid album name' });
      return;
    }

    const projectRoot = path.resolve(__dirname, '../../../');
    const scriptPath = path.join(projectRoot, 'scripts', 'optimize_all_images.js');

    if (!fs.existsSync(scriptPath)) {
      res.status(500).json({ error: 'Optimization script not found' });
      return;
    }

    // Run optimization script in the background using execFile to prevent command injection
    // Don't wait for it to complete
    const photosDir = req.app.get("photosDir");
    const albumPath = path.join(photosDir, sanitizedAlbum);
    
    if (!fs.lstatSync(albumPath, { throwIfNoEntry: false })?.isDirectory()) {
      res.status(404).json({ error: 'Album not found' });
      return;
    }
    execFile(process.execPath, [scriptPath, '--album', sanitizedAlbum], {
      cwd: projectRoot,
      env: { ...process.env, DATA_DIR },
    }, (err) => {
      if (err) {
        error('[AlbumManagement] Optimization error:', err);
      } else {
        info('[AlbumManagement] Optimization complete for album:', sanitizedAlbum);
      }
    });

    res.json({ 
      success: true, 
      message: 'Optimization started in background' 
    });
  } catch (err) {
    error('[AlbumManagement] Failed to trigger optimization:', err);
    res.status(500).json({ error: 'Failed to trigger optimization' });
  }
});

/**
 * Update photo order in an album
 */
router.post("/:album/photo-order", requireManager, async (req: Request, res: Response): Promise<void> => {
  try {
    const { album } = req.params;
    const { photoOrder, prepend = false } = req.body ?? {};
    
    const sanitizedAlbum = sanitizeName(album);
    if (!sanitizedAlbum) {
      res.status(400).json({ error: 'Invalid album name' });
      return;
    }

    // Validate photoOrder array
    if (!Array.isArray(photoOrder) || typeof prepend !== 'boolean') {
      res.status(400).json({ error: 'photoOrder must be an array' });
      return;
    }

    // Use exact disk names. Reject malformed entries before updating anything.
    if (photoOrder.some(item => !isMediaFilename(item?.filename))) {
      res.status(400).json({ error: 'Invalid photo filename' });
      return;
    }
    const filenames: string[] = photoOrder.map(item => item.filename);
    if (prepend) {
      // Upload batches finish out of order. Pin just this batch without
      // dropping items uploaded concurrently by another manager.
      const selected = new Set(filenames);
      for (const { filename } of getImagesInAlbum(sanitizedAlbum)) {
        if (!selected.has(filename)) filenames.push(filename);
      }
    }
    const imageOrders = filenames.map((filename, sort_order) => ({ filename, sort_order }));

    // Update the sort order in the database
    const success = updateImageSortOrder(sanitizedAlbum, imageOrders);
    
    if (!success) {
      res.status(409).json({ error: 'Failed to update photo order' });
      return;
    }

    // Invalidate cache for this album
    invalidateAlbumCache(sanitizedAlbum);
    
    // Regenerate static JSON files
    const appRoot = req.app.get('appRoot');
    await generateStaticJSONFiles(appRoot);
    
    info(`[AlbumManagement] Updated photo order for album: ${sanitizedAlbum} (${imageOrders.length} photos)`);

    res.json({ success: true });
  } catch (err) {
    error('[AlbumManagement] Failed to update photo order:', err);
    res.status(500).json({ error: 'Failed to update photo order' });
  }
});

/**
 * Update album sort order
 */
router.put('/sort-order', requireManager, async (req: Request, res: Response): Promise<void> => {
  try {
    const { albumOrders } = req.body ?? {};
    
    if (!Array.isArray(albumOrders)) {
      res.status(400).json({ error: 'Invalid album orders data' });
      return;
    }
    
    // Validate each entry has name and sort_order
    for (const entry of albumOrders) {
      if (typeof entry?.name !== 'string' || !Number.isSafeInteger(entry.sort_order) || entry.sort_order < 0) {
        res.status(400).json({ error: 'Each album must have name and sort_order' });
        return;
      }
    }
    
    const success = updateAlbumSortOrder(albumOrders);
    
    if (success) {
      info(`[AlbumManagement] Updated sort order for ${albumOrders.length} albums`);
      
      // Regenerate static JSON files
      const appRoot = req.app.get('appRoot');
      await generateStaticJSONFiles(appRoot);
      
      res.json({ success: true });
    } else {
      res.status(409).json({ error: 'Failed to update album order' });
    }
  } catch (err) {
    error('[AlbumManagement] Failed to update album order:', err);
    res.status(500).json({ error: 'Failed to update album order' });
  }
});

/**
 * Move album to folder (or remove from folder)
 */
router.put('/:albumName/move', requireManager, async (req: Request, res: Response): Promise<void> => {
  try {
    const { albumName } = req.params;
    const { folderName, folder_id, published, expectedPublished } = req.body ?? {};
    if ((folderName === undefined) === (folder_id === undefined) ||
        (folderName != null && typeof folderName !== 'string') ||
        (folder_id != null && !Number.isSafeInteger(folder_id)) ||
        (published !== undefined && typeof published !== 'boolean') ||
        (expectedPublished !== undefined && typeof expectedPublished !== 'boolean')) {
      res.status(400).json({ error: 'Invalid move destination' });
      return;
    }

    const album = getAlbumState(albumName);
    if (!album) {
      res.status(404).json({ error: 'Album not found' });
      return;
    }

    const target = folder_id != null
      ? getAllFolders().find(folder => folder.id === folder_id)
      : folderName != null ? getFolderState(folderName) : null;
    if (target === undefined) {
      res.status(404).json({ error: 'Folder not found' });
      return;
    }
    if (target && expectedPublished !== undefined && expectedPublished !== target.published) {
      res.status(409).json({ error: 'Folder visibility changed. Refresh before moving the album.' });
      return;
    }

    moveAlbumToFolder(album, target, target?.published ?? published ?? album.published);
    await regenerateAlbumVisibilityAssets(req.app.get('appRoot'), 'MoveAlbum');

    res.json({ success: true });
  } catch (err) {
    error('[AlbumManagement] Failed to move album:', err);
    res.status(500).json({ error: 'Failed to move album' });
  }
});

/**
 * Both thumbnail routes operate on an existing video. Render to temporary
 * siblings so a failed decode or out-of-range seek leaves both previews intact.
 */
async function setVideoThumbnail(req: Request, res: Response, custom: boolean): Promise<void> {
  const staged: Array<{ temp: string; output: string }> = [];
  try {
    const album = sanitizeName(req.params.albumName);
    const { filename } = req.params;
    if (!album || !isMediaFilename(filename) || !isVideoFilename(filename)) {
      res.status(400).json({ error: 'Invalid album or video name' });
      return;
    }

    const photosDir: string = req.app.get('photosDir');
    const optimizedDir: string = req.app.get('optimizedDir');
    const videoDir: string = req.app.get('videoDir');
    const paths = { photosDir, optimizedDir, videoDir, album, filename };
    assertMediaPaths(paths);
    const original = path.join(photosDir, album, filename);
    const source = fs.lstatSync(original, { throwIfNoEntry: false });
    if (!source?.isFile()) {
      res.status(404).json({ error: 'Video not found' });
      return;
    }
    if (hasPosterCollision(path.dirname(original), filename)) {
      res.status(409).json({ error: 'Another file shares this video poster' });
      return;
    }

    let input: string | Buffer;
    let timeString: string | undefined;
    if (custom) {
      if (!req.file?.mimetype.startsWith('image/')) {
        res.status(400).json({ error: 'A thumbnail image is required' });
        return;
      }
      input = req.file.path;
    } else {
      const timestamp: unknown = req.body?.timestamp;
      if (typeof timestamp !== 'number' || !Number.isFinite(timestamp) || timestamp < 0) {
        res.status(400).json({ error: 'Valid timestamp is required' });
        return;
      }
      const videoPath = path.join(videoDir, album, filename);
      const rotated = path.join(videoPath, 'original.mp4');
      if (!fs.lstatSync(videoPath, { throwIfNoEntry: false })?.isDirectory() ||
          !fs.lstatSync(rotated, { throwIfNoEntry: false })?.isFile()) {
        res.status(404).json({ error: 'Video not found or not yet processed' });
        return;
      }

      // Decode once at the selected sub-second timestamp. FFmpeg can exit
      // successfully with no output if the seek is past the last frame.
      timeString = timestamp.toFixed(3);
      const frame = await execFileAsync('ffmpeg', [
        '-nostdin', '-loglevel', 'error', '-ss', timeString, ...videoInputOptions, '-i', rotated,
        '-frames:v', '1', '-vf', 'scale=2048:2048:force_original_aspect_ratio=decrease',
        '-f', 'image2pipe', '-vcodec', 'mjpeg', '-pix_fmt', 'yuvj420p', '-threads', '1', '-q:v', '2', 'pipe:1',
      ], { encoding: 'buffer', maxBuffer: 16 * 1024 * 1024, timeout: 60000 });
      if (!frame.stdout.length) {
        res.status(400).json({ error: 'No video frame at this timestamp' });
        return;
      }
      input = frame.stdout;
    }

    for (const [variant, size, quality] of [['thumbnail', 512, 80], ['modal', 2048, 90]] as const) {
      const dir = path.join(optimizedDir, variant, album);
      fs.mkdirSync(dir, { recursive: true });
      const temp = path.join(dir, `.thumbnail-${crypto.randomUUID()}.jpg`);
      staged.push({ temp, output: path.join(dir, videoPosterFilename(filename)) });
      await sharp(input).rotate().resize(size, size, { fit: 'inside', withoutEnlargement: true })
        .jpeg({ quality }).toFile(temp);
    }
    const current = fs.lstatSync(original, { throwIfNoEntry: false });
    if (!current || current.ino !== source.ino || current.dev !== source.dev) {
      res.status(409).json({ error: 'Video changed during thumbnail generation' });
      return;
    }
    for (const { temp, output } of staged) fs.renameSync(temp, output);
    invalidateAlbumCache(album);
    res.json({ success: true, message: 'Thumbnail updated successfully', timestamp: timeString });
  } catch (err) {
    error('[VideoThumbnail] Failed to update video thumbnail:', err);
    res.status(500).json({ error: 'Failed to update video thumbnail' });
  } finally {
    for (const { temp } of staged) unlinkTempUpload(temp);
    unlinkTempUpload(req.file?.path);
  }
}

router.post('/:albumName/video/:filename/upload-thumbnail', requireManager, upload.single('thumbnail'),
  (req, res) => setVideoThumbnail(req, res, true));
router.post('/:albumName/video/:filename/update-thumbnail', requireManager,
  (req, res) => setVideoThumbnail(req, res, false));

export default router;
