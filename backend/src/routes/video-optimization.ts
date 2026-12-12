/** Playlist regeneration, full video reprocessing and GPU diagnostics. */
import express from 'express';
import { fileURLToPath } from 'node:url';
import { csrfProtection } from '../security.js';
import { DATA_DIR } from '../config.js';
import { watchMediaSession } from './optimization-stream.js';
import { requireManager } from '../auth/middleware.js';
import { MediaJobRunner } from '../utils/media-job.js';
import { notifyMediaJob } from '../utils/media-notification.js';

const router = express.Router();
router.use(csrfProtection);

const projectRoot = fileURLToPath(new URL('../../../', import.meta.url));
const videoJobs = new MediaJobRunner();
const gpuTest = new MediaJobRunner();

router.get('/status', requireManager, (_req, res) => {
  res.set('Cache-Control', 'no-store').json(videoJobs.status());
});

for (const operation of ['regenerate', 'reprocess']) {
  router.post(`/${operation}`, requireManager, watchMediaSession, (req, res) => {
    const { user } = req;
    const regenerate = operation === 'regenerate';
    const label = regenerate ? 'Video playlist regeneration' : 'Video reprocessing';
    const args = regenerate
      ? ['scripts/generate-master-playlists.js', '--force']
      : ['--import', 'tsx', 'scripts/reprocess_all_videos.js'];
    let processed = 0;
    let skipped = 0;
    let errors = 0;
    videoJobs.run(res, {
      operation,
      cwd: projectRoot,
      args,
      env: { DATA_DIR },
      reconnect: req.query.reconnect === 'true',
      formatLine(message, stream) {
        const count = message.match(/(Generated|Reprocessed|Skipped|Errors):\s*(\d+)/);
        if (count) {
          const value = Number(count[2]);
          if (count[1] === 'Errors') errors = value;
          else if (count[1] === 'Skipped') skipped = value;
          else processed = value;
        }
        return JSON.stringify({ type: stream, message });
      },
      formatComplete(exitCode, duration) {
        const summary = `${processed} processed, ${skipped} skipped, ${errors} failed`;
        const message = exitCode === 0
          ? `${label} complete (${Math.round(duration / 1000)}s) • ${summary}`
          : `${label} failed with code ${exitCode} • ${summary}`;
        return JSON.stringify({ type: 'complete', exitCode, message });
      },
      onExit: code => notifyMediaJob(
        user,
        regenerate ? 'video-optimization' : 'video-reprocessing',
        regenerate ? 'videoProcessing' : 'videoReprocessing',
        code,
        { videoName: label, albumName: 'Galleria' }
      )
    });
  });
}

router.post('/stop', requireManager, (_req, res) => {
  res.json(videoJobs.stop());
});

router.post('/test-gpu', requireManager, watchMediaSession, (_req, res) => {
  gpuTest.run(res, {
    operation: 'gpu-test',
    command: '/bin/bash',
    cwd: projectRoot,
    args: ['scripts/test-nvidia-hardware.sh'],
    env: { DATA_DIR },
    cancelOnDisconnect: true,
    formatComplete: exitCode => JSON.stringify({
      type: 'complete',
      exitCode,
      message: exitCode === 0 ? 'GPU diagnostic test completed' : 'GPU diagnostic test completed with errors'
    })
  });
});

export default router;
