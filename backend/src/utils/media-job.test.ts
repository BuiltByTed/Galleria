import assert from 'node:assert/strict';
import { EventEmitter, once } from 'node:events';
import test from 'node:test';
import type { Response } from 'express';
import { MediaJobRunner, progressMessage } from './media-job.js';

function client() {
  const lines: string[] = [];
  const response = Object.assign(new EventEmitter(), {
    writeHead() {},
    setTimeout() {},
    flushHeaders() {},
    status(code: number) { lines.push(String(code)); return this; },
    json() { this.end(); },
    write(line: string) { lines.push(line); },
    end() { this.emit('close'); }
  });
  return { lines, res: response as unknown as Response, done: once(response, 'close') };
}

const options = {
  operation: 'test',
  cwd: process.cwd(),
  args: ['-e', 'console.log("ran")'],
  formatComplete: (code: number) => `complete:${code}`
};

test('bulk stream parses split lines and UTF-8, replays output, and ends both clients', async () => {
  const runner = new MediaJobRunner();
  const first = client();
  const second = client();
  runner.run(first.res, {
    ...options,
    connected: 'connected',
    args: ['-e', `
      const bytes = Buffer.from('[1/2] (50%) 🖼️\\n');
      process.stdout.write(bytes.subarray(0, 13));
      setTimeout(() => process.stdout.write(bytes.subarray(13)), 10);
    `],
    formatLine: line => progressMessage(line) ?? line
  });
  runner.run(second.res, { ...options, reconnect: true });
  await Promise.all([first.done, second.done]);
  assert.deepEqual(first.lines, second.lines);
  assert.equal(first.lines.length, 3);
  assert.equal(JSON.parse(first.lines[1].slice(6)).message, '[1/2] (50%) 🖼️');
  assert.equal(first.lines[2], 'data: complete:0\n\n');
  assert.equal(runner.status().running, false);
});

test('a stale reconnect does not start a batch and distinct operations cannot attach to each other', async () => {
  const runner = new MediaJobRunner();
  const stale = client();
  runner.run(stale.res, { ...options, reconnect: true });
  assert.deepEqual(stale.lines, ['409']);
  const first = client();
  const other = client();
  runner.run(first.res, options);
  runner.run(other.res, { ...options, operation: 'unrelated' });
  assert.deepEqual(other.lines, ['409']);
  await first.done;
});

test('stopping ends the previous run once and its late exit cannot finish a replacement', async () => {
  const runner = new MediaJobRunner();
  const stopped = client();
  const replacement = client();
  runner.run(stopped.res, { ...options, args: ['-e', 'setTimeout(() => {}, 5000)'] });
  assert.equal(runner.stop().success, true);
  runner.run(replacement.res, options);
  await Promise.all([stopped.done, replacement.done]);
  assert.equal(stopped.lines.length, 1);
  assert.match(stopped.lines[0], /stopped by user/);
  assert.match(replacement.lines[0], /ran/);
  assert.equal(replacement.lines[1], 'data: complete:0\n\n');
});

test('a missing worker only sends one error even when close follows error', async () => {
  const runner = new MediaJobRunner();
  const failed = client();
  runner.run(failed.res, { ...options, command: 'galleria-nonexistent-executable' });
  await failed.done;
  assert.equal(failed.lines.length, 1);
  assert.match(failed.lines[0], /"type":"error"/);
  assert.equal(runner.status().isComplete, true);
});

test('large batches keep only a bounded replay history', async () => {
  const runner = new MediaJobRunner();
  const stream = client();
  runner.run(stream.res, { ...options, args: ['-e', 'for (let i=0; i<512; i++) console.log(i)'] });
  await stream.done;
  assert.equal(stream.lines.length, 513);
  assert.equal(runner.status().output?.length, 256);
});
