import assert from 'node:assert/strict';
import { mkdir, mkdtemp, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { parseOptimizedImage, resolveOptimizedImage } from './optimized-image.js';

test('optimized media paths decode each segment once', () => {
  assert.deepEqual(parseOptimizedImage('/thumbnail/Two%20Words/one%2520two.JPG'), {
    size: 'thumbnail', album: 'Two Words', filename: 'one%20two.JPG',
  });
  assert.deepEqual(parseOptimizedImage('/download/album/poster.webp'), {
    size: 'download', album: 'album', filename: 'poster.webp',
  });
});

test('optimized media requires exactly one safe album and one image filename', () => {
  for (const url of [
    '/modal', '/thumbnail/only', '/thumbnail//file.jpg', '/modal/al/b/file.jpg',
    '/download/al/%2ffile.jpg', '/modal/a%5Cb/file.jpg', '/modal/%2E%2E/file.jpg',
    '/thumbnail/al/hidden%00.jpg', '/thumbnail/al/file%', '/original/al/file.jpg',
    '/thumbnail/al/file.html', '/modal/al/.index.jpg', '/%64ownload/al/file.jpg',
  ]) assert.equal(parseOptimizedImage(url), null, url);
});

test('deleted images and symlinked albums cannot be served by stale file paths', async t => {
  const root = await realpath(await mkdtemp(path.join(tmpdir(), 'galleria-media-')));
  t.after(() => rm(root, { recursive: true, force: true }));
  const album = path.join(root, 'thumbnail', 'One');
  const file = path.join(album, 'image.jpg');
  await mkdir(album, { recursive: true });
  await writeFile(file, 'fixture');
  const image = parseOptimizedImage('/thumbnail/One/image.jpg')!;
  assert.equal(await resolveOptimizedImage(root, image), file);
  await symlink(album, path.join(root, 'thumbnail', 'Two'), 'dir');
  assert.equal(await resolveOptimizedImage(root, { ...image, album: 'Two' }), null);
  await rm(file);
  assert.equal(await resolveOptimizedImage(root, image), null);
});
