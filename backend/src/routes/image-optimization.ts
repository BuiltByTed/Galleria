/** Image optimization settings, single retries and bulk generation. */
import express from 'express';
import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { csrfProtection } from '../security.js';
import { DATA_DIR, PHOTOS_DIR, reloadConfig } from '../config.js';
import { getAlbumState, getDatabase } from '../database.js';
import { requireAdmin, requireManager } from '../auth/middleware.js';
import { ConfigInputError, updatedConfiguration } from '../utils/config-update.js';
import { writeConfig } from '../utils/write-config.js';
import { MediaJobRunner, progressMessage } from '../utils/media-job.js';
import { notifyMediaJob } from '../utils/media-notification.js';
import { mediaFile } from '../utils/media-file.js';
import { isMediaSegment, isPhotoName } from '../utils/job-media.js';
import { invalidateAlbumCache } from './albums.js';
import { generateStaticJSONFiles } from './static-json.js';
import { generateHomepageHTML } from './homepage-html.js';
import { broadcastOptimizationUpdate, queueOptimizationJob, watchMediaSession } from './optimization-stream.js';

const router = express.Router();
router.use(csrfProtection);

const jobs = new MediaJobRunner();
const projectRoot = fileURLToPath(new URL('../../../', import.meta.url));
const configPath = path.join(DATA_DIR, 'config.json');

router.get('/settings', requireManager, (_req, res) => {
  const config = JSON.parse(fs.readFileSync(configPath, 'utf8'));
  res.json({
    concurrency: config.environment?.optimization?.concurrency ?? 4,
    images: config.environment?.optimization?.images ?? {
      thumbnail: { quality: 60, maxDimension: 640 },
      modal: { quality: 90, maxDimension: 2048 },
      download: { quality: 100, maxDimension: 4096 }
    }
  });
});

router.put('/settings', requireAdmin, (req, res) => {
  const { concurrency, images } = req.body ?? {};
  const { thumbnail, modal, download } = images ?? req.body ?? {};
  if (!thumbnail || !modal || !download) {
    res.status(400).json({ error: 'Missing required settings' });
    return;
  }

  try {
    const current = JSON.parse(fs.readFileSync(configPath, 'utf8'));
    const optimization = {
      ...(concurrency === undefined ? {} : { concurrency }),
      images: { thumbnail, modal, download }
    };
    const config = updatedConfiguration(current, { environment: { optimization } });
    writeConfig(configPath, config);
    reloadConfig();
    res.json({ success: true, settings: config.environment.optimization });
  } catch (err) {
    if (err instanceof ConfigInputError) {
      res.status(400).json({ error: err.message });
      return;
    }
    res.status(500).json({ error: 'Failed to update optimization settings' });
  }
});

router.get('/status', requireManager, (_req, res) => {
  res.set('Cache-Control', 'no-store').json(jobs.status());
});

router.post('/retry-photo', requireManager, (req, res) => {
  const { album, filename } = req.body ?? {};
  if (!isMediaSegment(album) || !isPhotoName(filename)) {
    res.status(400).json({ error: 'Valid album and filename are required' });
    return;
  }

  const sourcePath = mediaFile(PHOTOS_DIR, album, filename);
  if (!sourcePath || !getAlbumState(album)) {
    res.status(404).json({ error: 'Photo not found' });
    return;
  }
  const source = fs.statSync(sourcePath);
  const appRoot = req.app.get('appRoot') ?? projectRoot;
  const scriptPath = path.join(projectRoot, 'scripts', 'optimize_new_image.js');
  const jobId = `${album}/${filename}:${randomUUID()}`;
  queueOptimizationJob(
    jobId, album, filename, scriptPath, projectRoot,
    progress => broadcastOptimizationUpdate(jobId, { album, filename, progress, state: 'optimizing' }),
    async () => {
      // A failed initial optimization has no metadata row. Do not overwrite an
      // existing title or resurrect a deleted/moved upload while retrying.
      const current = fs.lstatSync(sourcePath, { throwIfNoEntry: false });
      const state = getAlbumState(album);
      if (!state || !current || source.ino !== current.ino || source.dev !== current.dev) {
        throw new Error('Source changed during retry');
      }
      getDatabase().prepare(`
        INSERT INTO image_metadata (album, filename, media_type) VALUES (?, ?, 'photo')
        ON CONFLICT(album, filename) DO NOTHING
      `).run(album, filename);
      invalidateAlbumCache();
      await generateStaticJSONFiles(appRoot);
      if (state.show_on_homepage) await generateHomepageHTML(appRoot);
      broadcastOptimizationUpdate(jobId, { album, filename, progress: 100, state: 'complete' });
    },
    error => broadcastOptimizationUpdate(jobId, { album, filename, progress: 0, state: 'error', error })
  );
  res.status(202).json({ success: true, message: 'Photo optimization queued', jobId });
});

router.post('/stop', requireManager, (_req, res) => {
  res.json(jobs.stop());
});

router.post('/optimize', requireManager, watchMediaSession, (req, res) => {
  const { user } = req;
  const args = ['scripts/optimize_all_images.js'];
  if (req.body?.force === true) args.push('--force');
  let imagesOptimized = 0;
  jobs.run(res, {
    operation: 'optimize',
    cwd: projectRoot,
    args,
    env: { DATA_DIR },
    reconnect: req.query.reconnect === 'true',
    connected: JSON.stringify({ type: 'connected', message: 'Connected to optimization stream' }),
    formatLine(message, stream) {
      const processed = message.match(/^Images optimized:\s*(\d+)/);
      if (processed) imagesOptimized = Number(processed[1]);
      return progressMessage(message) ?? JSON.stringify({ type: stream, message });
    },
    formatComplete: exitCode => JSON.stringify({
      type: 'complete', message: `Process exited with code ${exitCode}`, exitCode
    }),
    onExit: code => notifyMediaJob(user, 'image-optimization', 'imageOptimization', code, { imagesOptimized })
  });
});

export default router;
