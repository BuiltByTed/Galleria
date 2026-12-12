/**
 * Album Folder Management Routes
 * Authenticated routes for creating, deleting, and managing album folders
 */

import { Router, Request, Response } from "express";
import { csrfProtection } from "../security.js";
import { error, info } from '../utils/logger.js';
import { sendNotificationToUser } from '../push-notifications.js';
import { translateNotification } from '../i18n-backend.js';
import { getActiveAdminIds } from '../database-users.js';
import { 
  getDatabase,
  getShareLinksForAlbum,
  getAlbumState,
  saveAlbumFolder,
  deleteFolderState,
  setFolderPublished,
  getAllFolders,
  getFolderState,
  setAlbumFolder,
  setAlbumPublished,
  getAlbumsInFolder,
  updateFolderSortOrder,
  deleteAlbumMetadata,
  deleteAlbumState
} from "../database.js";
import { generateStaticJSONFiles } from "./static-json.js";
import fs from "fs";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { cancelShareLinkExpiryTimer } from "../services/share-link-expiry-tracker.js";
import { rollbackRenamedPaths, type RenamedPath } from "../utils/rename-rollback.js";
import { generateHomepageHTML } from "./homepage-html.js";
import { invalidateAlbumCache } from "./albums.js";
import { requireAuth, requireManager } from '../auth/middleware.js';
import {
  deleteAlbumsFromFolder,
  FolderAlbumDeletionError,
  type FolderAlbum,
  type FolderAlbumDirectories,
} from "../utils/folder-album-deletion.js";

const router = Router();

// Apply CSRF protection to all routes in this router
router.use(csrfProtection);

async function refreshFolderAssets(appRoot: string): Promise<void> {
  invalidateAlbumCache();
  await generateStaticJSONFiles(appRoot);
  await generateHomepageHTML(appRoot);
}

/** Update membership, visibility and the previous folder as one operation. */
export function moveAlbumToFolder(
  album: NonNullable<ReturnType<typeof getAlbumState>>,
  target: { id: number; published: boolean } | null,
  published: boolean,
): void {
  const db = getDatabase();
  const folderId = target?.id ?? null;
  db.transaction(() => {
    if (!setAlbumFolder(album.name, folderId) || !setAlbumPublished(album.name, published)) {
      throw new Error('Album changed during move');
    }
    if (album.folder_id != null && album.folder_id !== folderId &&
        getAlbumsInFolder(album.folder_id).length === 0) {
      db.prepare('UPDATE album_folders SET published = 0, updated_at = CURRENT_TIMESTAMP WHERE id = ?')
        .run(album.folder_id);
    }
  })();
}


/**
 * Stage directories on their existing filesystems. A failed rename or SQLite
 * transaction restores the complete batch, including earlier albums.
 */
export function deleteManagedAlbums(
  albums: FolderAlbum[],
  directories: FolderAlbumDirectories,
  folder?: string,
): void {
  const staged: RenamedPath[] = [];
  const timerIds: number[] = [];
  try {
    getDatabase().transaction(() => {
      deleteAlbumsFromFolder(albums, directories, {
        pathExists: target => !!fs.lstatSync(target, { throwIfNoEntry: false }),
        removeDirectory: from => {
          // Do not follow symlinked optimized variant directories.
          const parent = path.dirname(from);
          if (!fs.lstatSync(parent).isDirectory() || !fs.lstatSync(from).isDirectory()) {
            throw new Error('Unexpected album directory');
          }
          const to = path.join(parent, `.galleria-delete-${randomUUID()}`);
          fs.renameSync(from, to);
          staged.push({ from, to });
        },
        collectShareLinkTimers: name => {
          for (const link of getShareLinksForAlbum(name)) timerIds.push(link.id);
        },
        deleteAlbumMetadata,
        deleteAlbumState,
      });
      if (folder !== undefined && !deleteFolderState(folder)) {
        throw new Error('Folder state was not deleted');
      }
    })();
  } catch (err) {
    rollbackRenamedPaths(staged);
    throw err;
  }

  for (const id of timerIds) cancelShareLinkExpiryTimer(id);
  // After commit, never restore public paths containing deleted media.
  for (const { to } of staged) {
    try {
      fs.rmSync(to, { recursive: true, force: true });
    } catch (err) {
      error('[AlbumManagement] Failed to purge staged directory:', to, err);
    }
  }
}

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
        tag,
        data: { type: notificationType }
      }, notificationType);
    }
  } catch (err) {
    error('[FolderManagement] Failed to send notification to admins:', err);
  }
}

/**
 * Sanitize folder name - allows letters, numbers, spaces, hyphens, and underscores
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
 * Get all folders (admin only)
 */
router.get("/", requireAuth, async (req: Request, res: Response): Promise<void> => {
  try {
    const folders = getAllFolders();
    res.json(folders);
  } catch (err) {
    error('[FolderManagement] Failed to fetch folders:', err);
    res.status(500).json({ error: 'Failed to fetch folders' });
  }
});

/**
 * Create a new folder
 */
router.post("/", requireManager, async (req: Request, res: Response): Promise<void> => {
  try {
    const { name, published } = req.body ?? {};
    
    if (!name) {
      res.status(400).json({ error: 'Folder name is required' });
      return;
    }

    const sanitizedName = sanitizeName(name);
    if (!sanitizedName) {
      res.status(400).json({ error: 'Invalid folder name. Use only letters, numbers, spaces, hyphens, and underscores.' });
      return;
    }

    // Check if folder already exists
    const existing = getFolderState(sanitizedName);
    if (existing) {
      res.status(400).json({ error: 'Folder already exists' });
      return;
    }

    if (published === true) {
      res.status(400).json({ error: 'Cannot publish an empty folder' });
      return;
    }

    // New folders are empty and must stay unpublished until albums are added.
    saveAlbumFolder(sanitizedName, false);
    info(`[FolderManagement] Created unpublished folder: ${sanitizedName}`);

    // Get the newly created folder to return full object
    const newFolder = getFolderState(sanitizedName);
    if (!newFolder) {
      res.status(500).json({ error: 'Failed to retrieve created folder' });
      return;
    }

    // Send push notification to all admins
    const userName = (req.user as any).name || (req.user as any).email;
    await notifyAllAdmins(
      'notifications.backend.folderCreatedTitle',
      'notifications.backend.folderCreatedBody',
      'folder-created',
      'folderCreated',
      {
        folderName: sanitizedName,
        createdBy: userName
      }
    ).catch(err => error('[FolderManagement] Failed to send folder creation notification:', err));

    // Regenerate static JSON files
    const appRoot = req.app.get('appRoot');
    await generateStaticJSONFiles(appRoot);

    res.json(newFolder);
  } catch (err) {
    error('[FolderManagement] Failed to create folder:', err);
    res.status(500).json({ error: 'Failed to create folder' });
  }
});

/**
 * Delete a folder
 * Query parameter: deleteAlbums=true to also delete all albums in the folder
 * Default behavior: Albums are moved to root level (folder_id set to NULL)
 */
router.delete("/:folder", requireManager, async (req: Request, res: Response): Promise<void> => {
  try {
    const { folder } = req.params;
    const deleteAlbums = req.query.deleteAlbums === 'true';
    
    const sanitizedFolder = sanitizeName(folder);
    if (!sanitizedFolder) {
      res.status(400).json({ error: 'Invalid folder name' });
      return;
    }

    // Get folder state to get folder ID
    const folderState = getFolderState(sanitizedFolder);
    if (!folderState) {
      res.status(404).json({ error: 'Folder not found' });
      return;
    }

    // Get albums in folder for notification BEFORE deletion
    const albumsInFolder = getAlbumsInFolder(folderState.id);
    const albumNames = albumsInFolder.map(a => a.name).join(', ') || 'none';

    if (deleteAlbums) {
      deleteManagedAlbums(albumsInFolder, {
        photosDir: req.app.get('photosDir'),
        optimizedDir: req.app.get('optimizedDir'),
        videoDir: req.app.get('videoDir'),
      }, sanitizedFolder);
    } else {
      // Never release hidden albums publicly if legacy rows retain a published flag.
      getDatabase().transaction(() => {
        if (!folderState.published) {
          for (const album of albumsInFolder) {
            if (!setAlbumPublished(album.name, false)) throw new Error('Folder contents changed');
          }
        }
        if (!deleteFolderState(sanitizedFolder)) throw new Error('Folder state was not deleted');
      })();
    }
    await refreshFolderAssets(req.app.get('appRoot'));

    // Send push notification to all admins
    const userName = (req.user as any).name || (req.user as any).email;
    
    // Determine the action taken
    let action: string;
    let bodyKey: string;
    if (albumsInFolder.length === 0) {
      action = 'empty';
      bodyKey = 'notifications.backend.folderDeletedBodyEmpty';
    } else if (deleteAlbums) {
      action = 'deleted';
      bodyKey = 'notifications.backend.folderDeletedBodyWithDeleted';
    } else {
      action = 'released';
      bodyKey = 'notifications.backend.folderDeletedBodyWithReleased';
    }
    
    await notifyAllAdmins(
      'notifications.backend.folderDeletedTitle',
      bodyKey,
      'folder-deleted',
      'folderDeleted',
      {
        folderName: sanitizedFolder,
        deletedBy: userName,
        albumCount: albumsInFolder.length,
        albumNames,
        action
      }
    ).catch(err => error('[FolderManagement] Failed to send folder deletion notification:', err));

    res.json({ success: true });
  } catch (err) {
    if (err instanceof FolderAlbumDeletionError) {
      error(`[FolderManagement] Failed to delete album ${err.failedAlbums[0]}:`, err.cause);
      res.status(500).json({
        error: 'Failed to delete all albums; folder was not deleted',
        failedAlbums: err.failedAlbums
      });
      return;
    }

    error('[FolderManagement] Failed to delete folder:', err);
    res.status(500).json({ error: 'Failed to delete folder' });
  }
});

/**
 * Toggle folder published state
 */
router.patch("/:folder/publish", requireManager, async (req: Request, res: Response): Promise<void> => {
  try {
    const { folder } = req.params;
    const { published } = req.body ?? {};
    
    const sanitizedFolder = sanitizeName(folder);
    if (!sanitizedFolder) {
      res.status(400).json({ error: 'Invalid folder name' });
      return;
    }

    if (typeof published !== 'boolean') {
      res.status(400).json({ error: 'Published state must be a boolean' });
      return;
    }

    // Check if folder exists
    const folderState = getFolderState(sanitizedFolder);
    if (!folderState) {
      res.status(404).json({ error: 'Folder not found' });
      return;
    }

    const albumsInFolder = getAlbumsInFolder(folderState.id);
    if (published && albumsInFolder.length === 0) {
      res.status(400).json({ error: 'Cannot publish empty folder. Add albums to this folder first.' });
      return;
    }
    const albumNames = albumsInFolder.map(a => a.name).join(', ') || 'none';
    const albumsUpdated = albumsInFolder.length;
    getDatabase().transaction(() => {
      if (!setFolderPublished(sanitizedFolder, published)) throw new Error('Folder changed');
      for (const album of albumsInFolder) {
        if (!setAlbumPublished(album.name, published)) throw new Error('Folder contents changed');
      }
    })();
    await refreshFolderAssets(req.app.get('appRoot'));

    // Send push notification to all admins
    const userName = (req.user as any).name || (req.user as any).email;
    const titleKey = published ? 'notifications.backend.folderPublishedTitle' : 'notifications.backend.folderUnpublishedTitle';
    const bodyKey = published ? 'notifications.backend.folderPublishedBody' : 'notifications.backend.folderUnpublishedBody';
    const tag = published ? 'folder-published' : 'folder-unpublished';
    const notificationType = published ? 'folderPublished' : 'folderUnpublished';
    const userKey = published ? 'publishedBy' : 'unpublishedBy';
    
    await notifyAllAdmins(
      titleKey,
      bodyKey,
      tag,
      notificationType,
      {
        folderName: sanitizedFolder,
        [userKey]: userName,
        albumCount: albumsInFolder.length,
        albumNames
      }
    ).catch(err => error('[FolderManagement] Failed to send folder publish/unpublish notification:', err));

    res.json({ 
      success: true, 
      folder: sanitizedFolder,
      published,
      albumsUpdated
    });
  } catch (err) {
    error('[FolderManagement] Failed to update folder published state:', err);
    res.status(500).json({ error: 'Failed to update folder published state' });
  }
});

/**
 * Move album to folder (or remove from folder if folderId is null)
 */
router.patch("/:folder/albums/:album", requireManager, async (req: Request, res: Response): Promise<void> => {
  try {
    const { folder, album } = req.params;
    
    const sanitizedAlbum = sanitizeName(album);
    if (!sanitizedAlbum) {
      res.status(400).json({ error: 'Invalid album name' });
      return;
    }

    const state = getAlbumState(sanitizedAlbum);
    if (!state) {
      res.status(404).json({ error: 'Album not found' });
      return;
    }
    const target = folder === 'none' ? null : getFolderState(folder);
    if (target === undefined) {
      res.status(404).json({ error: 'Folder not found' });
      return;
    }
    // The legacy folder endpoint should never implicitly publish a private album.
    moveAlbumToFolder(state, target, state.published && (target?.published ?? true));
    await refreshFolderAssets(req.app.get('appRoot'));

    res.json({ success: true });
  } catch (err) {
    error('[FolderManagement] Failed to move album to folder:', err);
    res.status(500).json({ error: 'Failed to move album to folder' });
  }
});

/**
 * Update folder sort order
 */
router.put('/sort-order', requireManager, async (req: Request, res: Response): Promise<void> => {
  try {
    const { folderOrders } = req.body ?? {};
    
    if (!Array.isArray(folderOrders)) {
      res.status(400).json({ error: 'Invalid folder orders data' });
      return;
    }
    
    // Validate each entry has name and sort_order
    for (const entry of folderOrders) {
      if (typeof entry?.name !== 'string' || !Number.isSafeInteger(entry.sort_order) || entry.sort_order < 0) {
        res.status(400).json({ error: 'Each folder must have name and sort_order' });
        return;
      }
    }
    
    const success = updateFolderSortOrder(folderOrders);
    
    if (success) {
      info(`[FolderManagement] Updated sort order for ${folderOrders.length} folders`);
      
      // Regenerate static JSON files
      const appRoot = req.app.get('appRoot');
      await generateStaticJSONFiles(appRoot);
      
      res.json({ success: true });
    } else {
      res.status(409).json({ error: 'Failed to update folder order' });
    }
  } catch (err) {
    error('[FolderManagement] Failed to update folder order:', err);
    res.status(500).json({ error: 'Failed to update folder order' });
  }
});

export default router;
