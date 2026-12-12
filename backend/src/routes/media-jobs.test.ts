import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import express from 'express';
import sharp from 'sharp';

const root = mkdtempSync(path.join(tmpdir(), 'galleria-media-jobs-'));
process.env.DATA_DIR = root;
const config = JSON.parse(readFileSync(new URL('../../../config/config.defaults.json', import.meta.url), 'utf8'));
config.openai.apiKey = 'test-only';
writeFileSync(path.join(root, 'config.json'), JSON.stringify(config));
const gallery = await import('../database.js');
const accounts = await import('../database-users.js');
const manager = accounts.createUser({ email: 'manager@example.org', role: 'manager' });
const viewer = accounts.createUser({ email: 'viewer@example.org', role: 'viewer' });

const app = express();
app.set('appRoot', root);
app.use(express.json());
app.use((req, _res, next) => {
  (req as any).session = { userId: req.get('x-role') === 'viewer' ? viewer.id : manager.id };
  next();
});
app.use('/titles', (await import('./ai-titles.js')).default);
app.use('/images', (await import('./image-optimization.js')).default);
app.use('/video', (await import('./video-optimization.js')).default);
app.use('/stream', (await import('./optimization-stream.js')).default);

const server = app.listen(0, '127.0.0.1');
await once(server, 'listening');
const address = server.address();
assert.ok(address && typeof address === 'object');
const base = `http://127.0.0.1:${address.port}`;
const request = globalThis.fetch;
const album = 'Test Album';
const albumDir = path.join(root, 'photos', album);
mkdirSync(albumDir, { recursive: true });
gallery.saveAlbum(album);
const image = sharp({ create: { width: 640, height: 400, channels: 3, background: '#f00' } });
await image.png().toFile(path.join(albumDir, 'Original.png'));

test.after(() => {
  server.close();
  server.closeAllConnections();
  gallery.closeDatabase();
  rmSync(root, { recursive: true, force: true });
});

function post(route: string, data: unknown) {
  return request(base + route, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(data)
  });
}

test('job logs and stream require a manager, availability returns only the configured flag', async () => {
  for (const route of ['/stream', '/titles/status', '/images/status', '/video/status', '/titles/availability']) {
    const response = await request(base + route, { headers: { 'x-role': 'viewer' } });
    assert.equal(response.status, 403, route);
  }
  assert.deepEqual(await (await request(base + '/titles/availability')).json(), { configured: true });
});

test('retries reject unsafe names, non-images and video without a poster before provider calls', async () => {
  for (const route of ['/titles/retry-photo', '/images/retry-photo']) {
    for (const filename of [null, 'file.txt', 'directory/file.jpg', '.', '..', ['image.jpg']]) {
      assert.equal((await post(route, { album, filename })).status, 400);
    }
  }
  writeFileSync(path.join(albumDir, 'Video.mp4'), 'not an image');
  gallery.saveImageMetadata(album, 'Video.mp4', null, null, 'video');
  assert.equal((await post('/titles/generate-single', { album, filename: 'Video.mp4' })).status, 404);
});

test('an AI preview sends a small JPEG and leaves saved metadata untouched', async t => {
  const filename = 'Original.png';
  gallery.saveImageMetadata(album, filename, 'Existing title', 'Existing description');
  let imageUrl = '';
  t.mock.method(globalThis, 'fetch', async (_url: string, init: RequestInit) => {
    imageUrl = JSON.parse(String(init.body)).messages[0].content[1].image_url.url;
    return Response.json({ choices: [{ message: { content: 'A New Title' } }] });
  });
  const result = await post('/titles/generate-single', { album, filename, dryRun: true });
  assert.equal(result.status, 200);
  assert.deepEqual(await result.json(), { success: true, title: 'A New Title' });
  assert.match(imageUrl, /^data:image\/jpeg;base64,/);
  const meta = await sharp(Buffer.from(imageUrl.split(',')[1], 'base64')).metadata();
  assert.equal(meta.width, 512);
  assert.equal(gallery.getImageMetadata(album, filename)?.title, 'Existing title');
  assert.equal(gallery.getImageMetadata(album, filename)?.description, 'Existing description');
});

test('a failed initial upload can be retried and reconciled by job ID with the stream', async () => {
  const filename = 'Recover.png';
  await image.png().toFile(path.join(albumDir, filename));
  assert.equal(gallery.getImageMetadata(album, filename), undefined);

  const stream = await request(base + '/stream', { signal: AbortSignal.timeout(15000) });
  assert.equal(stream.status, 200);
  const reader = stream.body!.pipeThrough(new TextDecoderStream()).getReader();
  let buffer = '';
  async function nextEvent() {
    while (!buffer.includes('\n\n')) {
      const { value, done } = await reader.read();
      assert.equal(done, false);
      buffer += value;
    }
    const end = buffer.indexOf('\n\n');
    const event = JSON.parse(buffer.slice(6, end));
    buffer = buffer.slice(end + 2);
    return event;
  }
  try {
    assert.deepEqual(await nextEvent(), { type: 'initial-state', jobs: [] });
    const response = await post('/images/retry-photo', { album, filename });
    assert.equal(response.status, 202);
    const { jobId } = await response.json();
    assert.ok(jobId);
    for (;;) {
      const event = await nextEvent();
      assert.equal(event.jobId, jobId);
      assert.notEqual(event.state, 'error', event.error);
      if (event.state === 'complete') break;
    }
    assert.equal(gallery.getImageMetadata(album, filename)?.media_type, 'photo');
    for (const size of ['thumbnail', 'modal', 'download']) {
      assert.ok(readFileSync(path.join(root, 'optimized', size, album, filename)).length > 0);
    }
  } finally {
    await reader.cancel();
  }
});
