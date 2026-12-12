/**
 * Route handler for static JSON generation.
 * Generates static JSON files for all albums to improve frontend loading performance.
 */

import { Router, Request, Response } from "express";
import fs from "fs";
import path from "path";
import { getAllAlbums } from "../database.js";
import { requireAdmin, requireManager } from '../auth/middleware.js';
import { invalidateAlbumCache } from './albums.js';
import { randomUUID } from 'node:crypto';
import { csrfProtection } from '../security.js';
import { serializeGeneration } from '../utils/serialize-generation.js';
import { albumJSON, homepageJSON } from '../utils/media-json.js';
import { error, info } from '../utils/logger.js';

const router = Router();

/**
 * Get the output directory for static JSON files
 */
function getOutputDir(appRoot: string): string {
  return path.join(appRoot, 'frontend', 'dist', 'albums-data');
}

// Publish each JSON document atomically. Rename also replaces an existing
// symlink instead of following it to a file outside the export directory.
async function writeJSON(outputDir: string, filename: string, data: unknown): Promise<void> {
  const temporary = path.join(outputDir, `.${randomUUID()}.tmp`);
  try {
    await fs.promises.writeFile(temporary, JSON.stringify(data), { flag: 'wx' });
    await fs.promises.rename(temporary, path.join(outputDir, filename));
  } finally {
    await fs.promises.rm(temporary, { force: true });
  }
}

type GenerationResult = { success: boolean; error?: string; albumCount?: number };

export const generateStaticJSONFiles = serializeGeneration(async (appRoot: string): Promise<GenerationResult> => {
  try {
    const outputDir = getOutputDir(appRoot);
    await fs.promises.mkdir(outputDir, { recursive: true });
    if (!(await fs.promises.lstat(outputDir)).isDirectory()) throw new Error('Invalid export directory');

    const publicAlbums = getAllAlbums().filter(album => album.published &&
      /^[a-zA-Z0-9 _-]+$/.test(album.name) && !/^(homepage|albums-list|_metadata)$/i.test(album.name));
    const albums = publicAlbums.map(album => album.name);
    const current = new Set(['homepage.json', 'albums-list.json', '_metadata.json', ...albums.map(name => `${name}.json`)]);
    for (const name of await fs.promises.readdir(outputDir)) {
      if (name.endsWith('.json') && !current.has(name)) await fs.promises.unlink(path.join(outputDir, name));
    }

    // Bound open file descriptors even for libraries with thousands of albums.
    for (const album of publicAlbums) {
      await writeJSON(outputDir, `${album.name}.json`, albumJSON(album.name, album.downloads_enabled));
    }
    await writeJSON(outputDir, 'homepage.json', homepageJSON());
    await writeJSON(outputDir, 'albums-list.json', albums);
    await writeJSON(outputDir, '_metadata.json', {
      generatedAt: new Date().toISOString(),
      albumCount: albums.length,
      albums,
    });
    info(`[StaticJSON] Generation complete! (${albums.length} albums)`);
    return { success: true, albumCount: albums.length };
  } catch (err) {
    const errorMessage = err instanceof Error ? err.message : 'Unknown error';
    error('[StaticJSON] Generation failed:', errorMessage);
    return { success: false, error: 'Failed to regenerate static JSON' };
  }
});

/**
 * POST /api/static-json/generate
 * Trigger static JSON generation (admin only)
 */
router.post("/generate", csrfProtection, requireAdmin, async (req: Request, res: Response): Promise<void> => {
  const appRoot = req.app.get('appRoot');
  const result = await generateStaticJSONFiles(appRoot);
  
  // Invalidate all album caches after regeneration
  invalidateAlbumCache();
  
  if (result.success) {
    res.json({ 
      success: true, 
      message: `Generated static JSON for ${result.albumCount} albums`,
      albumCount: result.albumCount
    });
  } else {
    res.status(500).json({ 
      success: false, 
      error: result.error 
    });
  }
});

/**
 * POST /api/static-json/regenerate
 * Trigger static JSON regeneration after batch uploads (manager access)
 */
router.post("/regenerate", csrfProtection, requireManager, async (req: Request, res: Response): Promise<void> => {
  const appRoot = req.app.get('appRoot');
  const result = await generateStaticJSONFiles(appRoot);
  
  // Invalidate all album caches after regeneration
  // This ensures fresh data is served after batch uploads
  invalidateAlbumCache();
  
  if (result.success) {
    res.json({ 
      success: true, 
      message: `Regenerated static JSON for ${result.albumCount} albums` 
    });
  } else {
    res.status(500).json({ 
      success: false, 
      error: result.error 
    });
  }
});

/**
 * GET /api/static-json/status
 * Get status of static JSON files
 */
router.get("/status", requireManager, async (req: Request, res: Response): Promise<void> => {
  try {
    const appRoot = req.app.get('appRoot');
    const outputDir = getOutputDir(appRoot);
    res.set('Cache-Control', 'private, no-store');
    const metadataPath = path.join(outputDir, '_metadata.json');
    
    if (!fs.existsSync(metadataPath)) {
      res.json({ 
        exists: false,
        message: 'Static JSON files have not been generated yet'
      });
      return;
    }
    
    const metadata = JSON.parse(fs.readFileSync(metadataPath, 'utf8'));
    res.json({ 
      exists: true,
      ...metadata
    });
  } catch (err) {
    res.status(500).json({ 
      error: 'Failed to read static JSON status' 
    });
  }
});

export default router;
