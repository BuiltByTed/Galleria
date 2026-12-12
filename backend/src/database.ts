/**
 * SQLite Database Module
 * Manages image metadata including AI-generated titles and descriptions
 */

import { createRequire } from 'module';
import { DB_PATH } from './config.js';
import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { info, error } from './utils/logger.js';

const require = createRequire(import.meta.url);
const Database = require('better-sqlite3');

let db: any = null;

/**
 * Initialize the database and create tables if they don't exist
 */
export function initializeDatabase(): any {
  if (db) {
    return db;
  }

  // Several modules need the database before the setup wizard runs.
  mkdirSync(dirname(DB_PATH), { recursive: true, mode: 0o700 });
  const connection = new Database(DB_PATH);
  try {
    configureConnection(connection);
    connection.transaction(() => initializeSchema(connection)).immediate();
    db = connection;
    return db;
  } catch (err) {
    connection.close();
    throw err;
  }
}

function configureConnection(db: any): void {
  // Performance optimizations
  db.pragma('journal_mode = WAL'); // Write-Ahead Logging for better concurrency
  db.pragma('synchronous = NORMAL'); // Faster writes, still safe
  db.pragma('cache_size = -64000'); // 64MB cache (negative = KB)
  db.pragma('temp_store = MEMORY'); // Store temp tables in memory
  db.pragma('mmap_size = 30000000000'); // 30GB memory-mapped I/O
  db.pragma('page_size = 4096'); // Optimize page size
  
  // Enable foreign keys
  db.pragma('foreign_keys = ON');
}

// Apply migrations together. Never expose a partially initialized connection.
function initializeSchema(db: any): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS users (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      email TEXT NOT NULL UNIQUE,
      password_hash TEXT,
      auth_methods TEXT NOT NULL DEFAULT '["google"]',
      mfa_enabled INTEGER NOT NULL DEFAULT 0,
      totp_secret TEXT,
      backup_codes TEXT,
      passkeys TEXT,
      google_id TEXT UNIQUE,
      name TEXT,
      picture TEXT,
      role TEXT NOT NULL DEFAULT 'viewer',
      is_active INTEGER NOT NULL DEFAULT 1,
      email_verified INTEGER NOT NULL DEFAULT 0,
      status TEXT NOT NULL DEFAULT 'active',
      invite_token TEXT UNIQUE,
      invite_expires_at TEXT,
      password_reset_token TEXT UNIQUE,
      password_reset_expires_at TEXT,
      created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
      updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
      last_login_at TEXT
    );

    CREATE TABLE IF NOT EXISTS mfa_attempts (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      ip_address TEXT,
      success INTEGER NOT NULL,
      created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
    );
    CREATE INDEX IF NOT EXISTS idx_mfa_attempts_user ON mfa_attempts(user_id, created_at);
    CREATE INDEX IF NOT EXISTS idx_mfa_attempts_created ON mfa_attempts(created_at);
    DELETE FROM mfa_attempts WHERE created_at <= datetime('now', '-1 day');

    CREATE TABLE IF NOT EXISTS push_subscriptions (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      endpoint TEXT NOT NULL UNIQUE,
      p256dh TEXT NOT NULL,
      auth TEXT NOT NULL,
      user_agent TEXT,
      created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
      last_used_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
    );
    CREATE INDEX IF NOT EXISTS idx_push_subscriptions_user_id ON push_subscriptions(user_id);
  `);

  if (!db.pragma('table_info(users)').some((col: any) => col.name === 'is_active')) {
    db.exec('ALTER TABLE users ADD COLUMN is_active INTEGER NOT NULL DEFAULT 1');
  }

  // Create albums table
  db.exec(`
    CREATE TABLE IF NOT EXISTS albums (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      name TEXT NOT NULL UNIQUE,
      published BOOLEAN NOT NULL DEFAULT 0,
      show_on_homepage BOOLEAN NOT NULL DEFAULT 0,
      downloads_enabled BOOLEAN NOT NULL DEFAULT 1,
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
      updated_at DATETIME DEFAULT CURRENT_TIMESTAMP
    )
  `);
  
  // Create album_folders table
  db.exec(`
    CREATE TABLE IF NOT EXISTS album_folders (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      name TEXT NOT NULL UNIQUE,
      published BOOLEAN NOT NULL DEFAULT 0,
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
      updated_at DATETIME DEFAULT CURRENT_TIMESTAMP
    )
  `);
  
  // Create image_metadata table
  db.exec(`
    CREATE TABLE IF NOT EXISTS image_metadata (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      album TEXT NOT NULL,
      filename TEXT NOT NULL,
      title TEXT,
      description TEXT,
      media_type TEXT NOT NULL DEFAULT 'photo',
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
      updated_at DATETIME DEFAULT CURRENT_TIMESTAMP,
      UNIQUE(album, filename)
    )
  `);
  
  // Create index for faster lookups
  db.exec(`
    CREATE INDEX IF NOT EXISTS idx_album_filename 
    ON image_metadata(album, filename)
  `);
  
  // Add sort_order column if it doesn't exist (migration)
  {
    const tableInfo = db.pragma('table_info(image_metadata)');
    const hasSortOrder = tableInfo.some((col: any) => col.name === 'sort_order');
    if (!hasSortOrder) {
      info('[Database] Adding sort_order column to image_metadata...');
      db.exec('ALTER TABLE image_metadata ADD COLUMN sort_order INTEGER');
    }
  }

  // Add media_type column if it doesn't exist (migration)
  {
    const tableInfo = db.pragma('table_info(image_metadata)');
    const hasMediaType = tableInfo.some((col: any) => col.name === 'media_type');
    if (!hasMediaType) {
      info('[Database] Adding media_type column to image_metadata...');
      db.exec("ALTER TABLE image_metadata ADD COLUMN media_type TEXT NOT NULL DEFAULT 'photo'");
      
      // Fix existing video records (detect by file extension)
      const videoExtensions = ['.mp4', '.mov', '.avi', '.webm', '.mkv', '.m4v', '.flv', '.wmv'];
      const allRecords = db.prepare('SELECT id, filename FROM image_metadata').all() as Array<{ id: number, filename: string }>;
      
      let videoCount = 0;
      const updateStmt = db.prepare('UPDATE image_metadata SET media_type = ? WHERE id = ?');
      
      for (const record of allRecords) {
        const ext = record.filename.substring(record.filename.lastIndexOf('.')).toLowerCase();
        if (videoExtensions.includes(ext)) {
          updateStmt.run('video', record.id);
          videoCount++;
        }
      }
      
      if (videoCount > 0) {
        info(`[Database] Updated ${videoCount} existing video records to media_type='video'`);
      }
      
      info('[Database] Successfully added media_type column');
    }
  }
  
  if (!db.pragma('table_info(albums)').some((col: any) => col.name === 'show_on_homepage')) {
    db.exec('ALTER TABLE albums ADD COLUMN show_on_homepage BOOLEAN NOT NULL DEFAULT 0');
  }

  // Add sort_order column to albums if it doesn't exist (migration)
  {
    const tableInfo = db.pragma('table_info(albums)');
    const hasSortOrder = tableInfo.some((col: any) => col.name === 'sort_order');
    if (!hasSortOrder) {
      info('[Database] Adding sort_order column to albums...');
      db.exec('ALTER TABLE albums ADD COLUMN sort_order INTEGER');
    }
  }

  // Add downloads_enabled column to albums if it doesn't exist (migration)
  {
    const tableInfo = db.pragma('table_info(albums)');
    const hasDownloadsEnabled = tableInfo.some((col: any) => col.name === 'downloads_enabled');
    if (!hasDownloadsEnabled) {
      info('[Database] Adding downloads_enabled column to albums...');
      db.exec('ALTER TABLE albums ADD COLUMN downloads_enabled BOOLEAN NOT NULL DEFAULT 1');
    }
  }
  
  // Add sort_order column to album_folders if it doesn't exist (migration)
  {
    const tableInfo = db.pragma('table_info(album_folders)');
    const hasSortOrder = tableInfo.some((col: any) => col.name === 'sort_order');
    if (!hasSortOrder) {
      info('[Database] Adding sort_order column to album_folders...');
      db.exec('ALTER TABLE album_folders ADD COLUMN sort_order INTEGER');
    }
  }
  
  // Add folder_id column to albums if it doesn't exist (migration)
  {
    const tableInfo = db.pragma('table_info(albums)');
    const hasFolderId = tableInfo.some((col: any) => col.name === 'folder_id');
    if (!hasFolderId) {
      info('[Database] Adding folder_id column to albums...');
      db.exec('ALTER TABLE albums ADD COLUMN folder_id INTEGER REFERENCES album_folders(id) ON DELETE SET NULL');
    }
  }
  
  // Create share_links table if it doesn't exist
  db.exec(`
    CREATE TABLE IF NOT EXISTS share_links (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      album TEXT NOT NULL,
      secret_key TEXT NOT NULL UNIQUE,
      expires_at DATETIME,
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
      notified INTEGER DEFAULT 0,
      video_id INTEGER REFERENCES image_metadata(id) ON DELETE CASCADE,
      FOREIGN KEY (album) REFERENCES albums(name) ON DELETE CASCADE ON UPDATE CASCADE
    )
  `);
  
  // Add notified column to share_links if it doesn't exist (migration)
  {
    const shareLinksTableInfo = db.pragma('table_info(share_links)');
    const hasNotifiedColumn = shareLinksTableInfo.some((col: any) => col.name === 'notified');
    if (!hasNotifiedColumn) {
      info('[Database] Adding notified column to share_links...');
      db.exec('ALTER TABLE share_links ADD COLUMN notified INTEGER DEFAULT 0');
    }
  }
  
  // NULL preserves existing album-wide links. A video link cannot survive a
  // move to another album or conversion to a photo. On album renames the
  // parent row cascades to share_links before image_metadata is updated.
  if (!db.pragma('table_info(share_links)').some((col: any) => col.name === 'video_id')) {
    db.exec('ALTER TABLE share_links ADD COLUMN video_id INTEGER REFERENCES image_metadata(id) ON DELETE CASCADE');
  }
  db.exec(`
    CREATE INDEX IF NOT EXISTS idx_share_links_video ON share_links(video_id);
    CREATE TRIGGER IF NOT EXISTS revoke_moved_video_links
    AFTER UPDATE OF album, media_type ON image_metadata
    BEGIN
      DELETE FROM share_links WHERE video_id = NEW.id
        AND (album <> NEW.album OR NEW.media_type <> 'video');
    END;
  `);

  // Create album_view_counts table for milestone tracking
  db.exec(`
    CREATE TABLE IF NOT EXISTS album_view_counts (
      album TEXT PRIMARY KEY,
      view_count INTEGER NOT NULL DEFAULT 0,
      last_milestone INTEGER NOT NULL DEFAULT 0,
      updated_at DATETIME DEFAULT CURRENT_TIMESTAMP,
      FOREIGN KEY (album) REFERENCES albums(name) ON DELETE CASCADE ON UPDATE CASCADE
    )
  `);
  
  // Create index for share links
  db.exec(`
    CREATE INDEX IF NOT EXISTS idx_share_links_secret 
    ON share_links(secret_key)
  `);
  
  db.exec(`
    CREATE INDEX IF NOT EXISTS idx_share_links_album 
    ON share_links(album)
  `);
  
  info('[Database] SQLite database initialized at:', DB_PATH);
  info('[Database] WAL mode enabled for better performance');
  info('[Database] All tables and migrations applied');
}

/**
 * Get the database instance
 */
export function getDatabase(): any {
  if (!db) {
    return initializeDatabase();
  }
  return db;
}

/**
 * Save or update image metadata
 */
export function saveImageMetadata(
  album: string,
  filename: string,
  title: string | null,
  description: string | null,
  mediaType?: 'photo' | 'video'
): void {
  const db = getDatabase();
  
  const stmt = db.prepare(`
    INSERT INTO image_metadata (album, filename, title, description, media_type)
    VALUES (?, ?, ?, ?, COALESCE(?, 'photo'))
    ON CONFLICT(album, filename) 
    DO UPDATE SET 
      title = excluded.title,
      description = excluded.description,
      media_type = COALESCE(?, image_metadata.media_type),
      updated_at = CURRENT_TIMESTAMP
  `);
  
  stmt.run(album, filename, title, description, mediaType ?? null, mediaType ?? null);
}

/**
 * Get image metadata by album and filename
 */
export function getImageMetadata(album: string, filename: string): {
  id: number;
  album: string;
  filename: string;
  title: string | null;
  description: string | null;
  media_type: 'photo' | 'video';
  created_at: string;
  updated_at: string;
} | undefined {
  const db = getDatabase();
  
  const stmt = db.prepare(`
    SELECT * FROM image_metadata 
    WHERE album = ? AND filename = ?
  `);
  
  return stmt.get(album, filename) as any;
}

export function getImageMetadataById(id: number): ReturnType<typeof getImageMetadata> {
  return getDatabase().prepare('SELECT * FROM image_metadata WHERE id = ?').get(id);
}

/**
 * Get all image metadata for an album
 */
export function getAlbumMetadata(album: string): Array<{
  id: number;
  album: string;
  filename: string;
  title: string | null;
  description: string | null;
  media_type: 'photo' | 'video';
  sort_order: number | null;
  created_at: string;
  updated_at: string;
}> {
  const db = getDatabase();
  
  const stmt = db.prepare(`
    SELECT * FROM image_metadata 
    WHERE album = ?
    ORDER BY 
      CASE WHEN sort_order IS NULL THEN 1 ELSE 0 END,
      sort_order ASC,
      filename ASC
  `);
  
  return stmt.all(album) as any[];
}

/**
 * Get all image metadata
 */
export function getAllMetadata(): Array<{
  id: number;
  album: string;
  filename: string;
  title: string | null;
  description: string | null;
  media_type: 'photo' | 'video';
  created_at: string;
  updated_at: string;
}> {
  const db = getDatabase();
  
  const stmt = db.prepare(`
    SELECT * FROM image_metadata 
    ORDER BY album, filename
  `);
  
  return stmt.all() as any[];
}

/**
 * Update image metadata
 */
export function updateImageMetadata(
  album: string,
  filename: string,
  title: string | null,
  description: string | null
): boolean {
  const db = getDatabase();
  
  const stmt = db.prepare(`
    UPDATE image_metadata 
    SET title = ?, description = ?, updated_at = CURRENT_TIMESTAMP
    WHERE album = ? AND filename = ?
  `);
  
  const result = stmt.run(title, description, album, filename);
  return result.changes > 0;
}

/**
 * Delete image metadata
 */
export function deleteImageMetadata(album: string, filename: string): boolean {
  const db = getDatabase();
  
  const stmt = db.prepare(`
    DELETE FROM image_metadata 
    WHERE album = ? AND filename = ?
  `);
  
  const result = stmt.run(album, filename);
  return result.changes > 0;
}

/**
 * Move image metadata from one album to another (keeps title/description/media_type).
 * Assigns sort_order at the end of the destination album when not provided.
 * Returns false if source row missing or destination already has the filename.
 */
export function moveImageMetadata(
  fromAlbum: string,
  toAlbum: string,
  filename: string,
  sortOrder?: number
): boolean {
  const db = getDatabase();

  try {
    const transaction = db.transaction(() => {
      const destExists = db
        .prepare(
          "SELECT id FROM image_metadata WHERE album = ? AND filename = ?"
        )
        .get(toAlbum, filename);
      if (destExists) {
        throw new Error("DESTINATION_EXISTS");
      }

      const source = db
        .prepare(
          "SELECT id FROM image_metadata WHERE album = ? AND filename = ?"
        )
        .get(fromAlbum, filename) as { id: number } | undefined;
      if (!source) {
        throw new Error("SOURCE_MISSING");
      }

      let nextSort = sortOrder;
      if (nextSort === undefined || nextSort === null) {
        const maxRow = db
          .prepare(
            "SELECT MAX(sort_order) as max_sort FROM image_metadata WHERE album = ?"
          )
          .get(toAlbum) as { max_sort: number | null };
        nextSort = (maxRow.max_sort ?? -1) + 1;

        // Null sort keys display after every numbered item. Preserve their
        // current filename order before assigning the appended item's key.
        const unsorted = db.prepare(`
          SELECT id FROM image_metadata
          WHERE album = ? AND sort_order IS NULL ORDER BY filename
        `).all(toAlbum) as { id: number }[];
        const assignOrder = db.prepare('UPDATE image_metadata SET sort_order = ? WHERE id = ?');
        for (const row of unsorted) assignOrder.run(nextSort++, row.id);
      }

      const result = db
        .prepare(
          `UPDATE image_metadata
           SET album = ?, sort_order = ?, updated_at = CURRENT_TIMESTAMP
           WHERE album = ? AND filename = ?`
        )
        .run(toAlbum, nextSort, fromAlbum, filename);

      if (result.changes === 0) {
        throw new Error("SOURCE_MISSING");
      }
    });

    transaction();
    return true;
  } catch (err: any) {
    if (err?.message === "DESTINATION_EXISTS" || err?.message === "SOURCE_MISSING") {
      return false;
    }
    error("[Database] Failed to move image metadata:", err);
    return false;
  }
}

/**
 * Delete all image metadata for an album
 */
export function deleteAlbumMetadata(album: string): number {
  const db = getDatabase();
  
  const stmt = db.prepare(`
    DELETE FROM image_metadata 
    WHERE album = ?
  `);
  
  const result = stmt.run(album);
  return result.changes;
}

/**
 * Create or update an album in the database
 */
export function saveAlbum(name: string, published: boolean = false): void {
  const db = getDatabase();
  
  const stmt = db.prepare(`
    INSERT INTO albums (name, published, show_on_homepage, downloads_enabled)
    VALUES (?, ?, 0, 1)
    ON CONFLICT(name) 
    DO UPDATE SET 
      published = excluded.published,
      updated_at = CURRENT_TIMESTAMP
  `);
  
  stmt.run(name, published ? 1 : 0);
}

// Public visibility requires both the album and its containing folder.
// Treat dangling references in older databases as private.
const publishedAlbum = `a.published = 1 AND (a.folder_id IS NULL OR EXISTS (
  SELECT 1 FROM album_folders f WHERE f.id = a.folder_id AND f.published = 1
))`;
const albumFields = `a.id, a.name, (${publishedAlbum}) AS published,
  a.show_on_homepage, a.downloads_enabled, a.folder_id, a.sort_order,
  a.created_at, a.updated_at`;

/**
 * Get album state by name
 */
export function getAlbumState(name: string): {
  id: number;
  name: string;
  published: boolean;
  show_on_homepage: boolean;
  downloads_enabled: boolean;
  folder_id: number | null;
  sort_order: number | null;
  created_at: string;
  updated_at: string;
} | undefined {
  const db = getDatabase();
  
  const stmt = db.prepare(`
    SELECT ${albumFields} FROM albums a
    WHERE a.name = ?
  `);
  
  const result = stmt.get(name) as any;
  if (result) {
    result.published = Boolean(result.published);
    result.show_on_homepage = Boolean(result.show_on_homepage);
    result.downloads_enabled = Boolean(result.downloads_enabled);
  }
  return result;
}

/**
 * Get all albums with their published state
 */
export function getAllAlbums(): Array<{
  id: number;
  name: string;
  published: boolean;
  show_on_homepage: boolean;
  downloads_enabled: boolean;
  folder_id: number | null;
  sort_order: number | null;
  created_at: string;
  updated_at: string;
}> {
  const db = getDatabase();
  
  const stmt = db.prepare(`
    SELECT ${albumFields} FROM albums a
    ORDER BY 
      CASE WHEN sort_order IS NULL THEN 1 ELSE 0 END,
      sort_order ASC,
      name ASC
  `);
  
  const results = stmt.all() as any[];
  return results.map(result => ({
    ...result,
    published: Boolean(result.published),
    show_on_homepage: Boolean(result.show_on_homepage),
    downloads_enabled: Boolean(result.downloads_enabled),
    folder_id: result.folder_id ?? null
  }));
}

/**
 * Get only published albums
 */
export function getPublishedAlbums(): Array<{
  id: number;
  name: string;
  published: boolean;
  created_at: string;
  updated_at: string;
}> {
  const db = getDatabase();
  
  const stmt = db.prepare(`
    SELECT * FROM albums a
    WHERE ${publishedAlbum}
    ORDER BY a.sort_order IS NULL, a.sort_order, a.name
  `);
  
  const results = stmt.all() as any[];
  return results.map(result => ({
    ...result,
    published: Boolean(result.published)
  }));
}

/**
 * Toggle album published state
 */
export function toggleAlbumPublished(name: string): boolean {
  const db = getDatabase();
  
  const stmt = db.prepare(`
    UPDATE albums 
    SET published = NOT published, updated_at = CURRENT_TIMESTAMP
    WHERE name = ?
  `);
  
  const result = stmt.run(name);
  return result.changes > 0;
}

/**
 * Set album published state
 */
export function setAlbumPublished(name: string, published: boolean): boolean {
  const db = getDatabase();
  
  const stmt = db.prepare(`
    UPDATE albums 
    SET published = ?, updated_at = CURRENT_TIMESTAMP
    WHERE name = ?
  `);
  
  const result = stmt.run(published ? 1 : 0, name);
  return result.changes > 0;
}

/**
 * Set album show_on_homepage state
 */
export function setAlbumShowOnHomepage(name: string, showOnHomepage: boolean): boolean {
  const db = getDatabase();
  
  const stmt = db.prepare(`
    UPDATE albums 
    SET show_on_homepage = ?, updated_at = CURRENT_TIMESTAMP
    WHERE name = ?
  `);
  
  const result = stmt.run(showOnHomepage ? 1 : 0, name);
  return result.changes > 0;
}

/**
 * Set album visibility and download state
 */
export function setAlbumVisibility(
  name: string,
  visibility: {
    published: boolean;
    show_on_homepage: boolean;
    downloads_enabled: boolean;
  }
): boolean {
  const db = getDatabase();

  const stmt = db.prepare(`
    UPDATE albums
    SET published = ?, show_on_homepage = ?, downloads_enabled = ?, updated_at = CURRENT_TIMESTAMP
    WHERE name = ?
  `);

  const result = stmt.run(
    visibility.published ? 1 : 0,
    visibility.show_on_homepage ? 1 : 0,
    visibility.downloads_enabled ? 1 : 0,
    name
  );
  return result.changes > 0;
}

/**
 * Set album downloads enabled state
 */
export function setAlbumDownloadsEnabled(name: string, downloadsEnabled: boolean): boolean {
  const db = getDatabase();

  const stmt = db.prepare(`
    UPDATE albums
    SET downloads_enabled = ?, updated_at = CURRENT_TIMESTAMP
    WHERE name = ?
  `);

  const result = stmt.run(downloadsEnabled ? 1 : 0, name);
  return result.changes > 0;
}

/**
 * Delete an album from the database
 */
export function deleteAlbumState(name: string): boolean {
  const db = getDatabase();
  
  const stmt = db.prepare(`
    DELETE FROM albums 
    WHERE name = ?
  `);
  
  const result = stmt.run(name);
  return result.changes > 0;
}

/**
 * Rename an album (updates albums table, image_metadata, and share_links via CASCADE)
 */
export function renameAlbum(oldName: string, newName: string): boolean {
  const db = getDatabase();
  
  try {
    return db.transaction(() => {
      const updated = db.prepare(`
        UPDATE albums SET name = ?, updated_at = CURRENT_TIMESTAMP
        WHERE name = ?
      `).run(newName, oldName);
      if (updated.changes !== 1) return false;

      db.prepare(`
        UPDATE image_metadata SET album = ?, updated_at = CURRENT_TIMESTAMP
        WHERE album = ?
      `).run(newName, oldName);
      return true;
    })();
  } catch (err) {
    error('[Database] Failed to rename album:', err);
    return false;
  }
}

// A stale client may reference an item that was moved or deleted. Reject the
// entire batch instead of committing an incomplete order and reporting success.
function applySortOrder(
  sql: string,
  orders: { name: string; sort_order: number }[],
  album?: string
): boolean {
  const db = getDatabase();
  try {
    const seen = new Set<string>();
    for (const { name, sort_order } of orders) {
      if (!name || seen.has(name) || !Number.isSafeInteger(sort_order) || sort_order < 0) return false;
      seen.add(name);
    }

    return db.transaction(() => {
      const stmt = db.prepare(sql);
      for (const { name, sort_order } of orders) {
        const result = album === undefined
          ? stmt.run(sort_order, name)
          : stmt.run(sort_order, name, album);
        if (result.changes !== 1) throw new Error('Stale sort order');
      }
      return true;
    })();
  } catch (err) {
    error('[Database] Failed to update sort order:', err);
    return false;
  }
}

export function updateImageSortOrder(album: string, imageOrders: { filename: string; sort_order: number }[]): boolean {
  return applySortOrder(
    'UPDATE image_metadata SET sort_order = ?, updated_at = CURRENT_TIMESTAMP WHERE filename = ? AND album = ?',
    imageOrders.map(({ filename, sort_order }) => ({ name: filename, sort_order })),
    album
  );
}

/**
 * Get all distinct album names from image_metadata
 */
export function getAlbumsFromMetadata(): string[] {
  const db = getDatabase();
  
  const stmt = db.prepare(`
    SELECT DISTINCT album FROM image_metadata 
    ORDER BY album
  `);
  
  const results = stmt.all() as Array<{ album: string }>;
  return results.map(r => r.album);
}

/**
 * Get all images from image_metadata for a specific album
 */
export function getImagesInAlbum(album: string): Array<{
  id: number;
  album: string;
  filename: string;
  title: string | null;
  description: string | null;
  media_type: 'photo' | 'video';
  sort_order: number | null;
  created_at: string;
  updated_at: string;
}> {
  const db = getDatabase();
  
  const stmt = db.prepare(`
    SELECT * FROM image_metadata 
    WHERE album = ?
    ORDER BY 
      CASE WHEN sort_order IS NULL THEN 1 ELSE 0 END,
      sort_order ASC,
      filename ASC
  `);
  
  return stmt.all(album) as any[];
}

/**
 * Get all images from published albums
 */
export function getImagesFromPublishedAlbums(): Array<{
  id: number;
  album: string;
  filename: string;
  title: string | null;
  description: string | null;
  media_type: 'photo' | 'video';
  downloads_enabled: boolean;
  sort_order: number | null;
  created_at: string;
  updated_at: string;
}> {
  const db = getDatabase();
  
  const stmt = db.prepare(`
    SELECT im.*, a.downloads_enabled AS downloads_enabled FROM image_metadata im
    INNER JOIN albums a ON im.album = a.name
    WHERE ${publishedAlbum}
    ORDER BY a.sort_order IS NULL, a.sort_order, a.name, im.sort_order IS NULL, im.sort_order, im.filename
  `);
  
  const results = stmt.all() as any[];
  return results.map(result => ({
    ...result,
    downloads_enabled: Boolean(result.downloads_enabled)
  }));
}

/**
 * Get all images from albums that should be shown on homepage
 */
export function getImagesForHomepage(): Array<{
  id: number;
  album: string;
  filename: string;
  title: string | null;
  description: string | null;
  media_type: 'photo' | 'video';
  downloads_enabled: boolean;
  sort_order: number | null;
  created_at: string;
  updated_at: string;
}> {
  const db = getDatabase();
  
  const stmt = db.prepare(`
    SELECT im.*, a.downloads_enabled AS downloads_enabled FROM image_metadata im
    INNER JOIN albums a ON im.album = a.name
    WHERE ${publishedAlbum} AND a.show_on_homepage = 1
    ORDER BY a.sort_order IS NULL, a.sort_order, a.name, im.sort_order IS NULL, im.sort_order, im.filename
  `);
  
  const results = stmt.all() as any[];
  return results.map(result => ({
    ...result,
    downloads_enabled: Boolean(result.downloads_enabled)
  }));
}

/**
 * Get count of images in an album
 */
export function getImageCountInAlbum(album: string): number {
  const db = getDatabase();
  
  const stmt = db.prepare(`
    SELECT COUNT(*) as count FROM image_metadata 
    WHERE album = ?
  `);
  
  const result = stmt.get(album) as { count: number };
  return result.count;
}

/**
 * Check if image exists in database
 */
export function imageExistsInDB(album: string, filename: string): boolean {
  const db = getDatabase();
  
  const stmt = db.prepare(`
    SELECT 1 FROM image_metadata 
    WHERE album = ? AND filename = ?
  `);
  
  return stmt.get(album, filename) !== undefined;
}

/**
 * Update sort order for multiple albums
 */
export function updateAlbumSortOrder(albumOrders: { name: string; sort_order: number }[]): boolean {
  return applySortOrder(
    'UPDATE albums SET sort_order = ?, updated_at = CURRENT_TIMESTAMP WHERE name = ?',
    albumOrders
  );
}

export interface ShareLink {
  id: number;
  album: string;
  video_id: number | null;
  secret_key: string;
  expires_at: string | null;
  created_at: string;
}

export function createShareLink(
  album: string,
  expiresAt: string | null,
  videoId: number | null = null
): ShareLink {
  const db = getDatabase();
  const secretKey = require('node:crypto').randomBytes(32).toString('hex');
  const link = db.prepare(`
    INSERT INTO share_links (album, secret_key, expires_at, video_id)
    SELECT @album, @secretKey, @expiresAt, @videoId
    WHERE @videoId IS NULL OR EXISTS (
      SELECT 1 FROM image_metadata
      WHERE id = @videoId AND album = @album AND media_type = 'video'
    )
    RETURNING *
  `).get({ album, secretKey, expiresAt, videoId });
  if (!link) throw new Error('Video does not belong to this album');
  return link;
}

export function getShareLinkBySecret(secretKey: string): ShareLink | undefined {
  return getDatabase().prepare('SELECT * FROM share_links WHERE secret_key = ?').get(secretKey);
}

/**
 * Check if a share link is expired
 */
export function isShareLinkExpired(shareLink: { expires_at: string | null }): boolean {
  if (shareLink.expires_at === null) return false;
  const expiresAt = Date.parse(shareLink.expires_at);
  return !Number.isFinite(expiresAt) || Date.now() >= expiresAt;
}

/**
 * Delete a share link by ID
 */
export function deleteShareLink(id: number): boolean {
  const db = getDatabase();
  
  const stmt = db.prepare(`
    DELETE FROM share_links 
    WHERE id = ?
  `);
  
  const result = stmt.run(id);
  return result.changes > 0;
}

/**
 * Delete all share links for an album
 */
export function deleteShareLinksForAlbum(album: string): number {
  const db = getDatabase();
  
  const stmt = db.prepare(`
    DELETE FROM share_links 
    WHERE album = ?
  `);
  
  const result = stmt.run(album);
  return result.changes;
}

/**
 * Get all share links for an album
 */
export function getShareLinksForAlbum(album: string): ShareLink[] {
  const db = getDatabase();
  
  const stmt = db.prepare(`
    SELECT * FROM share_links 
    WHERE album = ?
    ORDER BY created_at DESC
  `);
  
  return stmt.all(album) as any[];
}

/**
 * Delete expired share links (cleanup function)
 */
export function deleteExpiredShareLinks(): number {
  const db = getDatabase();
  
  const stmt = db.prepare(`
    DELETE FROM share_links 
    WHERE expires_at IS NOT NULL 
    AND (julianday(expires_at) IS NULL OR julianday(expires_at) <= julianday('now'))
  `);
  
  const result = stmt.run();
  return result.changes;
}

/**
 * Create or update an album folder in the database
 */
export function saveAlbumFolder(name: string, published: boolean = false): void {
  const db = getDatabase();
  
  const stmt = db.prepare(`
    INSERT INTO album_folders (name, published)
    VALUES (?, ?)
    ON CONFLICT(name) 
    DO UPDATE SET 
      published = excluded.published,
      updated_at = CURRENT_TIMESTAMP
  `);
  
  stmt.run(name, published ? 1 : 0);
}

/**
 * Get folder state by name
 */
export function getFolderState(name: string): {
  id: number;
  name: string;
  published: boolean;
  sort_order: number | null;
  created_at: string;
  updated_at: string;
} | undefined {
  const db = getDatabase();
  
  const stmt = db.prepare(`
    SELECT * FROM album_folders 
    WHERE name = ?
  `);
  
  const result = stmt.get(name) as any;
  if (result) {
    result.published = Boolean(result.published);
  }
  return result;
}

/**
 * Get all album folders with their published state
 */
export function getAllFolders(): Array<{
  id: number;
  name: string;
  published: boolean;
  sort_order: number | null;
  created_at: string;
  updated_at: string;
}> {
  const db = getDatabase();
  
  const stmt = db.prepare(`
    SELECT * FROM album_folders 
    ORDER BY 
      CASE WHEN sort_order IS NULL THEN 1 ELSE 0 END,
      sort_order ASC,
      name ASC
  `);
  
  const results = stmt.all() as any[];
  return results.map(result => ({
    ...result,
    published: Boolean(result.published)
  }));
}

/**
 * Get only published folders
 */
export function getPublishedFolders(): Array<{
  id: number;
  name: string;
  published: boolean;
  sort_order: number | null;
  created_at: string;
  updated_at: string;
}> {
  const db = getDatabase();
  
  const stmt = db.prepare(`
    SELECT * FROM album_folders 
    WHERE published = 1
    ORDER BY 
      CASE WHEN sort_order IS NULL THEN 1 ELSE 0 END,
      sort_order ASC,
      name ASC
  `);
  
  const results = stmt.all() as any[];
  return results.map(result => ({
    ...result,
    published: Boolean(result.published)
  }));
}

/**
 * Set folder published state
 */
export function setFolderPublished(name: string, published: boolean): boolean {
  const db = getDatabase();
  
  const stmt = db.prepare(`
    UPDATE album_folders 
    SET published = ?, updated_at = CURRENT_TIMESTAMP
    WHERE name = ?
  `);
  
  const result = stmt.run(published ? 1 : 0, name);
  return result.changes > 0;
}

/**
 * Delete a folder from the database
 * Note: This will set folder_id to NULL for all albums in this folder
 */
export function deleteFolderState(name: string): boolean {
  const db = getDatabase();
  
  const stmt = db.prepare(`
    DELETE FROM album_folders 
    WHERE name = ?
  `);
  
  const result = stmt.run(name);
  return result.changes > 0;
}

/**
 * Get albums in a specific folder
 */
export function getAlbumsInFolder(folderId: number): Array<{
  id: number;
  name: string;
  published: boolean;
  show_on_homepage: boolean;
  downloads_enabled: boolean;
  folder_id: number | null;
  sort_order: number | null;
  created_at: string;
  updated_at: string;
}> {
  const db = getDatabase();
  
  const stmt = db.prepare(`
    SELECT * FROM albums 
    WHERE folder_id = ?
    ORDER BY 
      CASE WHEN sort_order IS NULL THEN 1 ELSE 0 END,
      sort_order ASC,
      name ASC
  `);
  
  const results = stmt.all(folderId) as any[];
  return results.map(result => ({
    ...result,
    published: Boolean(result.published),
    show_on_homepage: Boolean(result.show_on_homepage),
    downloads_enabled: Boolean(result.downloads_enabled),
    folder_id: result.folder_id ?? null
  }));
}

/**
 * Get albums not in any folder
 */
export function getAlbumsWithoutFolder(): Array<{
  id: number;
  name: string;
  published: boolean;
  show_on_homepage: boolean;
  downloads_enabled: boolean;
  folder_id: number | null;
  sort_order: number | null;
  created_at: string;
  updated_at: string;
}> {
  const db = getDatabase();
  
  const stmt = db.prepare(`
    SELECT * FROM albums 
    WHERE folder_id IS NULL
    ORDER BY 
      CASE WHEN sort_order IS NULL THEN 1 ELSE 0 END,
      sort_order ASC,
      name ASC
  `);
  
  const results = stmt.all() as any[];
  return results.map(result => ({
    ...result,
    published: Boolean(result.published),
    show_on_homepage: Boolean(result.show_on_homepage),
    downloads_enabled: Boolean(result.downloads_enabled),
    folder_id: null
  }));
}

/**
 * Set album's folder
 */
export function setAlbumFolder(albumName: string, folderId: number | null): boolean {
  const db = getDatabase();
  
  const stmt = db.prepare(`
    UPDATE albums 
    SET folder_id = ?, updated_at = CURRENT_TIMESTAMP
    WHERE name = ?
  `);
  
  const result = stmt.run(folderId, albumName);
  return result.changes > 0;
}

/**
 * Update sort order for multiple folders
 */
export function updateFolderSortOrder(folderOrders: { name: string; sort_order: number }[]): boolean {
  return applySortOrder(
    'UPDATE album_folders SET sort_order = ?, updated_at = CURRENT_TIMESTAMP WHERE name = ?',
    folderOrders
  );
}

/**
 * Increment view count for an album (for milestone tracking)
 */
export function incrementAlbumViewCount(album: string): void {
  const db = getDatabase();
  
  const stmt = db.prepare(`
    INSERT INTO album_view_counts (album, view_count, updated_at)
    VALUES (?, 1, CURRENT_TIMESTAMP)
    ON CONFLICT(album)
    DO UPDATE SET 
      view_count = view_count + 1,
      updated_at = CURRENT_TIMESTAMP
  `);
  
  stmt.run(album);
}

/**
 * Get all album view counts
 */
export function getAllAlbumViewCounts(): Map<string, { views: number, lastMilestone: number }> {
  const db = getDatabase();
  
  const stmt = db.prepare(`
    SELECT album, view_count, last_milestone
    FROM album_view_counts
    ORDER BY view_count DESC
  `);
  
  const results = stmt.all() as Array<{ album: string, view_count: number, last_milestone: number }>;
  const viewCounts = new Map<string, { views: number, lastMilestone: number }>();
  
  for (const row of results) {
    viewCounts.set(row.album, {
      views: row.view_count,
      lastMilestone: row.last_milestone
    });
  }
  
  return viewCounts;
}

/**
 * Update last milestone reached for an album
 */
export function updateAlbumMilestone(album: string, milestone: number): void {
  const db = getDatabase();
  
  const stmt = db.prepare(`
    UPDATE album_view_counts
    SET last_milestone = MAX(last_milestone, ?), updated_at = CURRENT_TIMESTAMP
    WHERE album = ?
  `);
  
  stmt.run(milestone, album);
}


/**
 * Close the database connection
 */
export function closeDatabase(): void {
  if (db) {
    db.close();
    db = null;
    info('[Database] Database connection closed');
  }
}
