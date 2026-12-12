/**
 * Ensures ffmpeg spawn failures reject instead of hanging the Promise.
 * Trigger: empty PATH so spawn emits ENOENT (same class as missing ffmpeg).
 */
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { extractThumbnail, generateHLS, rotateVideo, getVideoMetadata, processVideo } from './video-processor.js';

async function withEmptyPath<T>(fn: () => Promise<T>): Promise<T> {
  const prev = process.env.PATH;
  process.env.PATH = '';
  try {
    return await fn();
  } finally {
    if (prev === undefined) {
      delete process.env.PATH;
    } else {
      process.env.PATH = prev;
    }
  }
}

test('extractThumbnail rejects when ffmpeg spawn fails', async () => {
  await withEmptyPath(async () => {
    await assert.rejects(
      () => extractThumbnail('/tmp/galleria-missing.mp4', '/tmp/galleria-thumb.jpg', 200),
      (err: unknown) => {
        assert.ok(err instanceof Error);
        assert.match(err.message, /ffmpeg spawn failed/i);
        return true;
      }
    );
  });
});

test('rotateVideo rejects when ffmpeg spawn fails', async () => {
  await withEmptyPath(async () => {
    await assert.rejects(
      () =>
        rotateVideo(
          '/tmp/galleria-missing.mp4',
          '/tmp/galleria-rotated.mp4',
          { width: 1920, height: 1080, duration: 10, rotation: 90 }
        ),
      (err: unknown) => {
        assert.ok(err instanceof Error);
        assert.match(err.message, /ffmpeg spawn failed/i);
        return true;
      }
    );
  });
});

test('generateHLS rejects when ffmpeg spawn fails', async t => {
  const outDir = mkdtempSync(path.join(tmpdir(), 'galleria-hls-'));
  t.after(() => rmSync(outDir, { recursive: true, force: true }));
  await withEmptyPath(async () => {
    await assert.rejects(
      () =>
        generateHLS(
          '/tmp/galleria-missing.mp4',
          outDir,
          { name: '720p', height: 720, videoBitrate: '2500k', audioBitrate: '128k' },
          4,
          false
        ),
      (err: unknown) => {
        assert.ok(err instanceof Error);
        assert.match(err.message, /ffmpeg spawn failed/i);
        return true;
      }
    );
  });
});

test('getVideoMetadata rejects when ffprobe spawn fails', async () => {
  await withEmptyPath(() => assert.rejects(getVideoMetadata('missing.mp4'), /ffprobe spawn failed/i));
});

test('a short portrait clip produces usable thumbnails and an accurate master playlist', async t => {
  const encoders = spawnSync('ffmpeg', ['-hide_banner', '-encoders'], { encoding: 'utf8' });
  if (!encoders.stdout?.includes('libx264') || spawnSync('ffprobe', ['-version']).status !== 0) {
    t.skip('requires ffmpeg with libx264 and ffprobe');
    return;
  }
  const root = mkdtempSync(path.join(tmpdir(), 'galleria-video-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const file = path.join(root, 'portrait.mp4');
  const clip = spawnSync('ffmpeg', [
    '-nostdin', '-loglevel', 'error', '-f', 'lavfi', '-i', 'testsrc2=s=120x160:r=12:d=0.5',
    '-c:v', 'libx264', '-threads', '1', file
  ]);
  assert.equal(clip.status, 0, clip.stderr.toString());
  await processVideo(file, 'Test Album', 'portrait.mp4', root);
  const dir = path.join(root, 'video', 'Test Album', 'portrait.mp4');
  const master = readFileSync(path.join(dir, 'master.m3u8'), 'utf8');
  assert.match(master, /RESOLUTION=180x240/);
  assert.match(master, /240p\/playlist.m3u8/);
  const variant = readFileSync(path.join(dir, '240p', 'playlist.m3u8'), 'utf8');
  assert.match(variant, /#EXT-X-TARGETDURATION:[1-9]/);
  assert.ok(statSync(path.join(dir, '240p', 'segment000.ts')).size > 0);
  for (const size of ['thumbnail', 'modal']) {
    assert.ok(statSync(path.join(root, 'optimized', size, 'Test Album', 'portrait.jpg')).size > 0);
  }
});

test('video processing rejects linked output directories before creating files', async t => {
  const root = mkdtempSync(path.join(tmpdir(), 'galleria-video-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  mkdirSync(path.join(root, 'video', 'Album'), { recursive: true });
  symlinkSync(root, path.join(root, 'video', 'Album', 'sample.mp4'), 'dir');
  await assert.rejects(processVideo('sample.mp4', 'Album', 'sample.mp4', root), /Invalid video output path/);
});
