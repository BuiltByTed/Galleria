/** AI title suggestions, individual title retries and bulk generation. */
import express from 'express';
import path from 'node:path';
import { readFileSync } from 'node:fs';
import { mediaFile } from '../utils/media-file.js';
import { hasPosterCollision, videoPosterFilename } from '../utils/media-disk-cleanup.js';
import { watchMediaSession } from './optimization-stream.js';
import { fileURLToPath } from 'node:url';
import sharp from 'sharp';
import { csrfProtection } from '../security.js';
import { getDatabase, getImageMetadata } from '../database.js';
import { requireManager } from '../auth/middleware.js';
import { DATA_DIR, PHOTOS_DIR, OPTIMIZED_DIR, getCurrentConfig } from '../config.js';
import { error } from '../utils/logger.js';
import { MediaJobRunner, progressMessage } from '../utils/media-job.js';
import { notifyMediaJob } from '../utils/media-notification.js';
import { isMediaSegment, isPhotoName, isVideoName } from '../utils/job-media.js';
import { generateStaticJSONFiles } from './static-json.js';
import { generateHomepageHTML } from './homepage-html.js';
import { invalidateAlbumCache } from './albums.js';

const projectRoot = fileURLToPath(new URL('../../../', import.meta.url));
const router = express.Router();
const titles = new MediaJobRunner();
router.use(csrfProtection);

function configuredKey(): string | undefined {
  const key = JSON.parse(readFileSync(path.join(DATA_DIR, 'config.json'), 'utf8')).openai?.apiKey;
  return typeof key === 'string' ? key.trim() : undefined;
}

async function refreshTitles() {
  invalidateAlbumCache();
  await generateStaticJSONFiles(projectRoot);
  await generateHomepageHTML(projectRoot);
}

router.get('/status', requireManager, (_req, res) => {
  res.set('Cache-Control', 'no-store').json(titles.status());
});

router.get('/availability', requireManager, (_req, res) => {
  res.set('Cache-Control', 'no-store').json({ configured: Boolean(configuredKey()) });
});

router.get('/check-missing', requireManager, (_req, res) => {
  const result = getDatabase().prepare(`
    SELECT COUNT(*) as count FROM image_metadata
    WHERE title IS NULL OR trim(title) = ''
  `).get() as { count: number };
  res.json({ hasMissingTitles: result.count > 0, missingCount: result.count });
});

router.post('/stop', requireManager, (_req, res) => {
  res.json(titles.stop());
});

async function generateSinglePhotoTitle(req: express.Request, res: express.Response) {
  const { album, filename, language, dryRun } = req.body ?? {};
  if (!isMediaSegment(album) || (!isPhotoName(filename) && !isVideoName(filename))) {
    return res.status(400).json({ error: 'Valid album and filename are required' });
  }

  const apiKey = configuredKey();
  if (!apiKey) {
    return res.status(400).json({ error: 'OpenAI API key not configured' });
  }

  const media = getImageMetadata(album, filename);
  const original = mediaFile(PHOTOS_DIR, album, filename);
  if (!media || !original) {
    return res.status(404).json({ error: 'Media not found' });
  }
  const isVideo = isVideoName(filename);
  const thumbnailName = isVideo ? videoPosterFilename(filename) : filename;
  const thumbnail = !hasPosterCollision(path.dirname(original), filename)
    ? mediaFile(OPTIMIZED_DIR, 'thumbnail', album, thumbnailName)
    : undefined;
  if (isVideo && !thumbnail) {
    return res.status(404).json({ error: 'Video thumbnail not found' });
  }

  try {
    // Strip private metadata and cap upload dimensions even on a thumbnail cache miss.
    // Never send the original video (or label its JPEG thumbnail as image/mp4).
    const jpeg = await sharp(thumbnail ?? original)
      .rotate()
      .resize(512, 512, { fit: 'inside', withoutEnlargement: true })
      .jpeg({ quality: 85 })
      .toBuffer();

    const { default: OpenAI } = await import('openai');
    const openai = new OpenAI({ apiKey, timeout: 30000, maxRetries: 1 });
    const locale = language ?? getCurrentConfig().branding?.language ?? 'en';
    const code = typeof locale === 'string' && /^[a-z]{2}(-[a-z]{2})?$/i.test(locale)
      ? locale.slice(0, 2).toLowerCase()
      : 'en';
    const languageName = new Intl.DisplayNames(['en'], { type: 'language', fallback: 'none' }).of(code) ?? 'English';
    const response = await openai.chat.completions.create({
      model: 'gpt-4o-mini',
      messages: [{
        role: 'user',
        content: [
          { type: 'text', text: `Generate a concise, descriptive 3-8 word image title in ${languageName}. Output only the title, with natural capitalization.` },
          { type: 'image_url', image_url: { url: `data:image/jpeg;base64,${jpeg.toString('base64')}`, detail: 'low' } }
        ]
      }],
      max_tokens: 50
    });
    const title = response.choices[0]?.message?.content?.trim().replace(/^["']|["']$/g, '').trim();
    if (!title) return res.status(502).json({ error: 'No title generated' });

    // Edit dialogs can preview a suggestion without modifying the saved title.
    if (dryRun !== true) {
      const result = getDatabase().prepare(`
        UPDATE image_metadata SET title = ?, updated_at = CURRENT_TIMESTAMP
        WHERE id = ? AND album = ? AND filename = ? AND title IS ?
      `).run(title, media.id, album, filename, media.title);
      if (!result.changes) {
        return res.status(409).json({ error: 'Media changed during generation' });
      }
      await refreshTitles();
    }
    return res.json({ success: true, title });
  } catch {
    // Provider errors can contain authentication or image data.
    error('[AITitles] Failed to generate single title');
    return res.status(502).json({ error: 'Failed to generate title' });
  }
}

router.post('/generate-single', requireManager, generateSinglePhotoTitle);
router.post('/retry-photo', requireManager, generateSinglePhotoTitle);

router.post('/generate', requireManager, watchMediaSession, (req, res) => {
  const { user } = req;
  const args = ['scripts/generate-ai-titles.js'];
  if (req.query.forceRegenerate === 'true') args.push('--force');
  let generated = 0;
  titles.run(res, {
    operation: 'generate',
    cwd: projectRoot,
    args,
    env: { DATA_DIR },
    reconnect: req.query.reconnect === 'true',
    formatLine(line, stream) {
      if (stream === 'stderr') return 'ERROR: Title generation reported an error';
      const waiting = line.match(/^WAITING:(\d+)$/);
      if (waiting) return JSON.stringify({ type: 'waiting', seconds: Number(waiting[1]) });
      if (line.startsWith('TITLE_UPDATE:')) generated++;
      return progressMessage(line) ?? line;
    },
    formatError: message => `__ERROR__ ${message}`,
    formatComplete: code => code === 0 ? '__COMPLETE__' : `__ERROR__ Process exited with code ${code}`,
    async onExit(code) {
      if (generated) await refreshTitles();
      await notifyMediaJob(user, 'ai-titles', 'aiTitles', code, {
        albumName: getCurrentConfig().branding?.siteName || 'Galleria',
        titlesGenerated: generated
      });
    }
  });
});

export default router;
