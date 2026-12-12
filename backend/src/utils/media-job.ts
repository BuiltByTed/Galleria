import { spawn, type ChildProcess } from 'node:child_process';
import { createInterface } from 'node:readline';
import type { Response } from 'express';
import { error, warn } from './logger.js';

interface JobOptions {
  operation: string;
  cwd: string;
  command?: string;
  args: string[];
  env?: NodeJS.ProcessEnv;
  reconnect?: boolean;
  connected?: string;
  cancelOnDisconnect?: boolean;
  formatLine?: (line: string, stream: 'stdout' | 'stderr') => string;
  formatError?: (message: string) => string;
  formatComplete: (exitCode: number, durationMs: number) => string;
  onExit?: (exitCode: number) => Promise<void>;
}

interface Job {
  options: JobOptions;
  process: ChildProcess;
  clients: Set<Response>;
  output: string[];
  isComplete: boolean;
}

const maxHistory = 256;

function connect(job: Job, res: Response) {
  res.writeHead(200, {
    'Content-Type': 'text/event-stream',
    'Cache-Control': 'no-store, no-transform',
    'Connection': 'keep-alive',
    'X-Accel-Buffering': 'no'
  });
  res.setTimeout(0);
  res.flushHeaders();
  for (const line of job.output) res.write(`data: ${line}\n\n`);
  job.clients.add(res);
  res.once('close', () => job.clients.delete(res));
}

function broadcast(job: Job, message: string) {
  if (job.isComplete) return;
  if (job.output.length === maxHistory) job.output.shift();
  job.output.push(message);
  for (const client of job.clients) {
    // Slow clients can reconnect and replay history instead of buffering forever.
    if (client.destroyed || client.writableEnded || client.writableLength > 2 * 1024 * 1024) {
      job.clients.delete(client);
      client.destroy();
    } else {
      client.write(`data: ${message}\n\n`);
    }
  }
}

function fail(job: Job, message: string) {
  return job.options.formatError?.(message) ?? JSON.stringify({ type: 'error', message });
}

/**
 * One active process per job category. All callbacks capture their own job so a
 * stopped process, notification or cleanup timer can never finish a newer run.
 */
export class MediaJobRunner {
  private current?: Job;

  status() {
    const job = this.current;
    return job
      ? { running: !job.isComplete, operation: job.options.operation, isComplete: job.isComplete, output: job.output }
      : { running: false };
  }

  run(res: Response, options: JobOptions) {
    if (this.current && !this.current.isComplete) {
      if (this.current.options.operation !== options.operation) {
        res.status(409).json({ error: 'Another operation is in progress' });
        return;
      }
      this.attach(this.current, res);
      return;
    }
    if (options.reconnect) {
      res.status(409).json({ error: 'Job is no longer running' });
      return;
    }

    const startedAt = Date.now();
    const child = spawn(options.command ?? process.execPath, options.args, {
      cwd: options.cwd,
      env: { ...process.env, TERM: 'dumb', ...options.env },
      // Give subprocesses (especially ffmpeg) a group that can be stopped together.
      detached: process.platform !== 'win32',
      stdio: ['ignore', 'pipe', 'pipe']
    });
    const job: Job = {
      options, process: child, clients: new Set(), output: [], isComplete: false
    };
    this.current = job;
    this.attach(job, res);
    if (options.connected) broadcast(job, options.connected);

    for (const stream of ['stdout', 'stderr'] as const) {
      // A UTF-8 character, progress line or title update can span multiple chunks.
      const lines = createInterface({ input: child[stream], crlfDelay: Infinity });
      lines.on('line', (line) => {
        if (job.isComplete || !line.trim()) return;
        const message = line.slice(0, 4096);
        broadcast(job, options.formatLine?.(message, stream) ?? JSON.stringify({ type: stream, message }));
      });
    }
    child.once('error', (err) => {
      error(`[${options.operation}] Process failed:`, err.message);
      this.finish(job, fail(job, 'Failed to run process'));
    });
    child.once('close', (code) => {
      if (job.isComplete) return;
      // A signal also delivers close, with a null exit code.
      const exitCode = code ?? 1;
      this.finish(job, options.formatComplete(exitCode, Date.now() - startedAt));
      options.onExit?.(exitCode).catch(err => warn(`[${options.operation}] Completion handler failed:`, err));
    });
  }

  private attach(job: Job, res: Response) {
    connect(job, res);
    if (job.options.cancelOnDisconnect) {
      res.once('close', () => {
        if (this.current === job && job.clients.size === 0) this.stop();
      });
    }
  }

  stop() {
    const job = this.current;
    if (!job || job.isComplete) return { success: false, message: 'No running job to stop' };
    try {
      const child = job.process;
      if (process.platform !== 'win32' && child.pid) {
        process.kill(-child.pid, 'SIGTERM');
      } else if (!child.kill('SIGTERM')) {
        return { success: false, message: 'Could not stop job' };
      }
      this.finish(job, fail(job, 'Job stopped by user'));
      return { success: true, message: 'Job stopped successfully' };
    } catch (err) {
      error('[MediaJob] Could not stop job:', err);
      return { success: false, message: 'Could not stop job' };
    }
  }

  private finish(job: Job, message: string) {
    if (job.isComplete) return;
    broadcast(job, message);
    job.isComplete = true;
    for (const client of job.clients) client.end();
    job.clients.clear();
    setTimeout(() => {
      if (this.current === job) this.current = undefined;
    }, 5 * 60 * 1000).unref();
  }
}

export function progressMessage(line: string): string | undefined {
  const match = line.match(/^\[(\d+)\/(\d+)\]\s*\((\d+)%\)/);
  if (!match) return;
  return JSON.stringify({
    type: 'progress',
    current: Number(match[1]),
    total: Number(match[2]),
    percent: Number(match[3]),
    message: line
  });
}
