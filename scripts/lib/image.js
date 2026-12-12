import fs from 'node:fs/promises';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import sharp from 'sharp';
import { mediaPath } from './files.js';

export function isImage(filename) {
  return !filename.startsWith('.') && /\.(jpe?g|png|webp|gif|avif)$/i.test(filename);
}

export async function optimizeImage(album, filename, version, quality, dimension) {
  if (!isImage(filename)) throw new Error('Unsupported image extension');
  const source = mediaPath('photos', album, filename);
  const output = mediaPath('optimized', version, album, filename);
  const directory = path.dirname(output);
  await fs.mkdir(directory, { recursive: true });
  const temporary = path.join(directory, '.' + randomUUID());
  const original = await fs.stat(source);
  if (!original.isFile()) throw new Error('Invalid source image');
  try {
    const image = sharp(source).rotate().resize(dimension, dimension, {
      fit: 'inside', withoutEnlargement: true
    });
    // Match the file extension used by the server's MIME type detection.
    switch (path.extname(filename).toLowerCase()) {
      case '.png': image.png({ quality }); break;
      case '.gif': image.gif(); break;
      case '.webp': image.webp({ quality }); break;
      case '.avif': image.avif({ quality }); break;
      default: image.jpeg({ quality, mozjpeg: true });
    }
    await image.toFile(temporary);
    const current = await fs.stat(source);
    if (current.ino !== original.ino || current.mtimeMs !== original.mtimeMs) {
      throw new Error('Source changed during optimization');
    }
    await fs.rename(temporary, output);
  } finally {
    await fs.rm(temporary, { force: true });
  }
}
