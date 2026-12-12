/** Shared upload progress stream and bounded image optimization queue. */
import express from 'express';
import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';
import { DATA_DIR } from '../config.js';
import { currentSessionUser, requireManager } from '../auth/middleware.js';
import { error } from '../utils/logger.js';

const router = express.Router();

interface OptimizationJob {
  album: string;
  filename: string;
  progress: number;
  state: 'queued' | 'optimizing' | 'generating-title' | 'complete' | 'error' | 'rotation' | '240p' | '360p' | '720p' | '1080p' | 'thumbnail' | 'modal-preview';
  error?: string;
  title?: string;
  message?: string;
  startTime: number;
  finishedAt?: number;
}

const optimizationJobs = new Map<string, OptimizationJob>();
const clients = new Set<express.Response>();

interface QueuedJob {
  jobId: string;
  album: string;
  filename: string;
  scriptPath: string;
  projectRoot: string;
  onProgress: (progress: number) => void;
  onComplete: () => Promise<void> | void;
  onError: (error: string) => void;
}

const optimizationQueue: QueuedJob[] = [];
const MAX_CONCURRENT_JOBS = 4;
let activeJobs = 0;

export function broadcastOptimizationUpdate(jobId: string, update: Partial<OptimizationJob>) {
  const job: OptimizationJob = {
    album: update.album!,
    filename: update.filename!,
    progress: 0,
    state: 'optimizing',
    startTime: Date.now(),
    ...optimizationJobs.get(jobId),
    ...update
  };
  job.finishedAt = job.state === 'complete' || job.state === 'error' ? Date.now() : undefined;
  optimizationJobs.set(jobId, job);

  const message = JSON.stringify({ type: 'optimization-update', jobId, ...job });
  for (const client of clients) {
    if (client.destroyed || client.writableEnded || client.writableLength > 2 * 1024 * 1024) {
      clients.delete(client);
      client.destroy();
    } else {
      client.write(`data: ${message}\n\n`);
    }
  }
}

function optimize(job: QueuedJob): Promise<void> {
  return new Promise((resolve, reject) => {
    broadcastOptimizationUpdate(job.jobId, { state: 'optimizing' });
    const child = spawn(process.execPath, [job.scriptPath, job.album, job.filename], {
      cwd: job.projectRoot,
      env: { ...process.env, DATA_DIR },
      timeout: 5 * 60 * 1000,
      killSignal: 'SIGKILL'
    });

    createInterface({ input: child.stdout, crlfDelay: Infinity }).on('line', line => {
      const match = line.match(/^PROGRESS:(\d+):/);
      if (match && Number(match[1]) <= 100) job.onProgress(Number(match[1]));
    });
    child.stderr.on('data', data => error('[OptimizationStream]', data.toString().trim()));

    // Node can emit both error and close. A single Promise settles only once.
    child.once('error', reject);
    child.once('close', (code, signal) => {
      if (code === 0) resolve();
      else reject(new Error(signal === 'SIGKILL' ? 'Optimization timed out' : 'Optimization failed'));
    });
  });
}

function processQueue() {
  while (activeJobs < MAX_CONCURRENT_JOBS && optimizationQueue.length) {
    const job = optimizationQueue.shift()!;
    activeJobs++;
    optimize(job)
      .then(() => job.onComplete())
      .catch(err => {
        error(`[OptimizationStream] Failed ${job.jobId}:`, err);
        job.onError(err?.message === 'Optimization timed out' ? err.message : 'Optimization failed');
      })
      .finally(() => {
        activeJobs--;
        processQueue();
      });
  }
}

export function queueOptimizationJob(
  jobId: string,
  album: string,
  filename: string,
  scriptPath: string,
  projectRoot: string,
  onProgress: QueuedJob['onProgress'],
  onComplete: QueuedJob['onComplete'],
  onError: QueuedJob['onError']
) {
  optimizationQueue.push({ jobId, album, filename, scriptPath, projectRoot, onProgress, onComplete, onError });
  broadcastOptimizationUpdate(jobId, { album, filename, progress: 0, state: 'queued' });
  processQueue();
}

// Long encodes must still be replayable for five minutes after completion.
setInterval(() => {
  const cutoff = Date.now() - 5 * 60 * 1000;
  for (const [jobId, job] of optimizationJobs) {
    if (job.finishedAt && job.finishedAt < cutoff) optimizationJobs.delete(jobId);
  }
}, 60 * 1000).unref();

// Long-running requests must also respect logout and permission changes.
export const watchMediaSession: express.RequestHandler = (req, res, next) => {
  const heartbeat = setInterval(() => {
    if (!req.session) return res.end();
    req.session.reload(err => {
      if (res.destroyed || res.writableEnded) return;
      try {
        const user = !err && req.session && currentSessionUser(req);
        if (user && (user.role === 'admin' || user.role === 'manager')) {
          res.write(': heartbeat\n\n');
          return;
        }
      } catch {
        error('[OptimizationStream] Failed to revalidate session');
      }
      res.end();
    });
  }, 30000);
  res.once('close', () => clearInterval(heartbeat));
  next();
};

router.get('/', requireManager, watchMediaSession, (_req, res) => {
  res.writeHead(200, {
    'Content-Type': 'text/event-stream',
    'Cache-Control': 'no-store, no-transform',
    'Connection': 'keep-alive',
    'X-Accel-Buffering': 'no'
  });
  res.setTimeout(0);
  res.flushHeaders();
  clients.add(res);

  const jobs = Array.from(optimizationJobs, ([jobId, job]) => ({ jobId, ...job }));
  res.write(`data: ${JSON.stringify({ type: 'initial-state', jobs })}\n\n`);

  res.once('close', () => clients.delete(res));
});

export default router;
