import { open } from 'node:fs/promises';
import { constants } from 'node:fs';
import path from 'node:path';
import type { Response } from 'express';
import { warn } from './logger.js';
import { redactLogText } from '../../../shared/log-message.js';

const MAX_BYTES = 64 * 1024;
const MAX_LINES = 100;

// Retain bytes until a newline arrives, including split UTF-8 characters.
// These cursors belong to one subscriber, never shared fs.watchFile listeners.
export function logTail(filename: string, prefix: string) {
  let offset = 0;
  let inode: number | undefined;
  let partial: Buffer = Buffer.alloc(0);
  return async () => {
    let file;
    try {
      file = await open(filename, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
      const stat = await file.stat();
      if (!stat.isFile()) return [];
      if (inode !== stat.ino || stat.size < offset) {
        inode = stat.ino;
        offset = 0;
        partial = Buffer.alloc(0);
      }
      if (offset === stat.size) return [];
      const start = Math.max(offset, stat.size - MAX_BYTES);
      const data = Buffer.alloc(stat.size - start);
      const { bytesRead } = await file.read(data, 0, data.length, start);
      const skipped = start > offset;
      offset = start + bytesRead;
      const bytes = Buffer.concat([skipped ? Buffer.alloc(0) : partial, data.subarray(0, bytesRead)]);
      const lastBreak = bytes.lastIndexOf(10);
      partial = bytes.subarray(Math.max(lastBreak + 1, bytes.length - MAX_BYTES));
      if (lastBreak < 0) return [];
      const startLine = skipped ? bytes.indexOf(10) + 1 : 0;
      return bytes.toString('utf8', startLine, lastBreak).split('\n')
        .filter(line => line.trim()).slice(-MAX_LINES).map(line => {
          const date = line.match(/^(\d{4}-\d\d-\d\d) (\d\d:\d\d:\d\d) ([+-]\d\d:\d\d):/);
          const time = date ? Date.parse(`${date[1]}T${date[2]}${date[3]}`) : 0;
          return { time, line: prefix + ' ' + redactLogText(line.slice(0, 4096)) };
        });
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
      inode = undefined;
      return [];
    } finally {
      await file?.close();
    }
  };
}

export function streamLogs(directory: string, res: Response) {
  const readLogs = [
    logTail(path.join(directory, 'backend-out.log'), '[BE]'),
    logTail(path.join(directory, 'backend-error.log'), '[BE-ERR]'),
    // Preserve the last entries from older PM2 installations during upgrades.
    logTail(path.join(directory, 'backend-out-0.log'), '[BE]'),
    logTail(path.join(directory, 'backend-error-0.log'), '[BE-ERR]'),
    logTail(path.join(directory, 'frontend-out.log'), '[FE]'),
    logTail(path.join(directory, 'frontend-error.log'), '[FE-ERR]'),
  ];
  res.set({
    'Content-Type': 'text/event-stream',
    'Cache-Control': 'private, no-store',
    'X-Accel-Buffering': 'no',
  });
  res.flushHeaders();
  let timer: NodeJS.Timeout | undefined;
  let closed = false;
  let initial = true;
  let heartbeat = Date.now();
  // Force periodic reauthentication on reconnect, even for a long-lived tab.
  const renewal = setTimeout(() => res.end(), 5 * 60_000);
  res.once('close', () => {
    closed = true;
    clearTimeout(timer);
    clearTimeout(renewal);
  });

  async function poll() {
    try {
      const entries = (await Promise.all(readLogs.map(read => read()))).flat();
      if (closed) return;
      const lines = entries.sort((a, b) => a.time - b.time).slice(-MAX_LINES).map(entry => entry.line);
      if (initial) {
        res.write(`data: ${JSON.stringify({ type: 'init', logs: lines })}\n\n`);
        initial = false;
      } else {
        for (const line of lines) {
          res.write(`data: ${JSON.stringify({ type: 'log', line })}\n\n`);
        }
      }
      if (Date.now() - heartbeat >= 25_000) {
        res.write(': heartbeat\n\n');
        heartbeat = Date.now();
      }
      const schedule = () => { if (!closed) timer = setTimeout(poll, 1000); };
      if (res.writableNeedDrain) res.once('drain', schedule);
      else schedule();
    } catch {
      warn('Log stream could not read a log file');
      res.end();
    }
  }
  void poll();
}
