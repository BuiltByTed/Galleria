import { spawnSync } from 'node:child_process';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import fs from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { after, test, mock } from 'node:test';
import express from 'express';
import sharp from 'sharp';

const root = fs.mkdtempSync(path.join(tmpdir(), 'galleria-album-management-'));
process.env.DATA_DIR = root;
mock.module('./homepage-html.js', { namedExports: {
  generateHomepageHTML: async () => ({ success: true }),
} });

const gallery = await import('../database.js');
const accounts = await import('../database-users.js');
const { default: albums } = await import('./album-management.js');
const { default: folders, deleteManagedAlbums } = await import('./folder-management.js');
const dirs = {
  photosDir: path.join(root, 'photos'),
  optimizedDir: path.join(root, 'optimized'),
  videoDir: path.join(root, 'video'),
};
const manager = accounts.createUser({ email: 'manager', role: 'manager' });
const app = express();
for (const [key, value] of Object.entries(dirs)) app.set(key, value);
app.set('appRoot', root);
app.use(express.json());
app.use((req, _res, next) => {
  req.session = { userId: manager.id } as any;
  next();
});
app.use('/albums', albums);
app.use('/folders', folders);
const server = app.listen(0, '127.0.0.1');
await once(server, 'listening');
after(() => {
  server.close();
  gallery.closeDatabase();
  fs.rmSync(root, { recursive: true, force: true });
});
const address = server.address();
assert.ok(address && typeof address === 'object');
const base = `http://127.0.0.1:${address.port}`;
const request = (url: string, method: string, body?: object) => fetch(base + url, {
  method, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
});

function createAlbum(name: string, filename: string): string {
  const dir = path.join(dirs.photosDir, name);
  fs.mkdirSync(dir, { recursive: true });
  gallery.saveAlbum(name, false);
  gallery.saveImageMetadata(name, filename, 'Title', null);
  const file = path.join(dir, filename);
  fs.writeFileSync(file, filename);
  return file;
}

test('reserved names and invalid folder assignments never create a directory', async () => {
  for (const body of [{ name: 'Albums-List' }, { name: 'New', folder_id: 998877 }]) {
    assert.equal((await request('/albums', 'POST', body)).status, 400);
    assert.equal(fs.existsSync(path.join(dirs.photosDir, body.name)), false);
    assert.equal(gallery.getAlbumState(body.name), undefined);
  }
});

test('deletion uses the exact stored filename and prepending an upload preserves earlier order', async () => {
  const original = createAlbum('Names', 'my_photo.jpg');
  const other = createAlbum('Names', 'My Photo.jpg');
  createAlbum('Names', 'Z.webp');
  const order = await request('/albums/Names/photo-order', 'POST', {
    prepend: true, photoOrder: [{ filename: 'Z.webp' }],
  });
  assert.equal(order.status, 200);
  assert.deepEqual(gallery.getImagesInAlbum('Names').map(i => i.filename), [
    'Z.webp', 'My Photo.jpg', 'my_photo.jpg',
  ]);
  assert.equal((await request('/albums/Names/photos/my_photo.jpg', 'DELETE')).status, 200);
  assert.equal(fs.existsSync(original), false);
  assert.equal(fs.readFileSync(other, 'utf8'), 'My Photo.jpg');
  assert.equal(gallery.getImageMetadata('Names', 'my_photo.jpg'), undefined);
});

test('stale publication changes block moves and releasing a private folder keeps albums private', async () => {
  createAlbum('Move', 'file.jpg');
  gallery.saveAlbumFolder('Target', true);
  const id = gallery.getFolderState('Target')!.id;
  const stale = await request('/albums/Move/move', 'PUT', { folderName: 'Target', expectedPublished: false });
  assert.equal(stale.status, 409);
  assert.equal(gallery.getAlbumState('Move')!.folder_id, null);
  assert.equal((await request('/albums/Move/move', 'PUT', { folder_id: id, expectedPublished: true })).status, 200);
  assert.equal(gallery.getAlbumState('Move')!.folder_id, id);
  assert.equal(gallery.getAlbumState('Move')!.published, true);
  assert.equal((await request('/folders/Target/publish', 'PATCH', { published: false })).status, 200);
  assert.equal((await request('/albums/Move/publish', 'PATCH', { published: true })).status, 409);
  gallery.setAlbumPublished('Move', true); // legacy inconsistent state
  assert.equal((await request('/folders/Target', 'DELETE')).status, 200);
  assert.equal(gallery.getAlbumState('Move')!.folder_id, null);
  assert.equal(gallery.getAlbumState('Move')!.published, false);
});

test('stale destination visibility prevents a photo move before any disk changes', async () => {
  const original = createAlbum('Source', 'photo.jpg');
  gallery.saveAlbum('Public', true);
  const move = (expectedPublished: unknown) => request('/albums/Source/photos/photo.jpg/move', 'POST', {
    destinationAlbum: 'Public', expectedPublished,
  });
  assert.equal((await move('false')).status, 400);
  assert.equal((await move(false)).status, 409);
  assert.equal(fs.existsSync(original), true);
  assert.equal(fs.existsSync(path.join(dirs.photosDir, 'Public')), false);
  assert.equal((await move(true)).status, 200);
  assert.equal(gallery.getImageMetadata('Public', 'photo.jpg')?.title, 'Title');
});

test('a failed batch deletion restores originals, optimized paths and metadata', () => {
  const file = createAlbum('Survivor', 'photo.jpg');
  const thumbnail = path.join(dirs.optimizedDir, 'thumbnail', 'Survivor');
  fs.mkdirSync(thumbnail, { recursive: true });
  assert.throws(() => deleteManagedAlbums([{ name: 'Survivor' }, { name: 'Missing' }], dirs));
  assert.ok(fs.existsSync(file));
  assert.ok(fs.existsSync(thumbnail));
  assert.equal(gallery.getImageMetadata('Survivor', 'photo.jpg')?.title, 'Title');
  deleteManagedAlbums([{ name: 'Survivor' }], dirs);
  assert.equal(gallery.getAlbumState('Survivor'), undefined);
  assert.equal(fs.existsSync(file), false);
  assert.equal(fs.existsSync(thumbnail), false);
  assert.equal(fs.readdirSync(dirs.photosDir).some(name => name.startsWith('.galleria-delete-')), false);
});

test('custom poster uploads require an existing video and update both image sizes', async () => {
  createAlbum('Clips', 'Clip.mp4');
  const frame = await sharp({ create: { width: 600, height: 300, channels: 3, background: 'green' } })
    .png().toBuffer();
  const form = new FormData();
  form.append('thumbnail', new Blob([frame], { type: 'image/png' }), 'frame.png');
  const upload = (file: string) => fetch(base + '/albums/Clips/video/' + file + '/upload-thumbnail', {
    method: 'POST', body: form,
  });
  assert.equal((await upload('Clip.jpg')).status, 400);
  assert.equal((await upload('Unknown.mp4')).status, 404);
  assert.equal((await upload('Clip.mp4')).status, 200);
  for (const [variant, width] of [['thumbnail', 512], ['modal', 600]] as const) {
    const result = await sharp(path.join(dirs.optimizedDir, variant, 'Clips', 'Clip.jpg')).metadata();
    assert.equal(result.width, width);
  }
});

test('WebP upload returns a unique job and completes optimization alongside a video with the same base name', async () => {
  createAlbum('Photos', 'Scene.mp4');
  fs.writeFileSync(path.join(root, 'config.json'), JSON.stringify({ environment: {} }));
  const frame = await sharp({ create: { width: 30, height: 20, channels: 3, background: 'blue' } })
    .webp().toBuffer();
  const form = new FormData();
  form.append('photo', new Blob([frame], { type: 'image/webp' }), 'scene.webp');
  const response = await fetch(base + '/albums/Photos/upload', { method: 'POST', body: form });
  assert.equal(response.status, 200);
  const result = await response.json();
  assert.equal(result.filename, 'Scene.webp');
  assert.ok(result.jobId.startsWith('Photos/Scene.webp:'));
  const timeout = Date.now() + 15000;
  while (!gallery.getImageMetadata('Photos', 'Scene.webp') && Date.now() < timeout) {
    await new Promise(resolve => setTimeout(resolve, 50));
  }
  assert.equal(gallery.getImageMetadata('Photos', 'Scene.webp')?.media_type, 'photo');
  assert.ok(fs.existsSync(path.join(dirs.optimizedDir, 'thumbnail', 'Photos', 'Scene.webp')));
});

test('seeking beyond the final video frame preserves the selected poster', async t => {
  const video = path.join(dirs.videoDir, 'Seek', 'Frame.mp4');
  fs.mkdirSync(video, { recursive: true });
  const fixture = spawnSync('ffmpeg', [
    '-nostdin', '-loglevel', 'error', '-f', 'lavfi', '-i', 'color=blue:size=64x32:duration=1',
    '-c:v', 'mpeg4', '-threads', '1', path.join(video, 'original.mp4'),
  ], { timeout: 10000 });
  if (fixture.error || fixture.status !== 0) return t.skip('FFmpeg test fixture unavailable');
  createAlbum('Seek', 'Frame.mp4');
  const route = '/albums/Seek/video/Frame.mp4/update-thumbnail';
  assert.equal((await request(route, 'POST', { timestamp: 0.25 })).status, 200);
  const thumbnail = path.join(dirs.optimizedDir, 'thumbnail', 'Seek', 'Frame.jpg');
  const previous = fs.readFileSync(thumbnail);
  assert.equal((await request(route, 'POST', { timestamp: 5 })).status, 400);
  assert.deepEqual(fs.readFileSync(thumbnail), previous);
});
