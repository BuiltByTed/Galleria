import fs from 'node:fs';
import path from 'node:path';
import type { RequestHandler } from 'express';
import multer from 'multer';
import sharp from 'sharp';

// Keep the original off disk. Only publish files decoded and re-encoded by
// sharp, regardless of the filename or the MIME type sent by the browser.
const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 5 * 1024 * 1024, files: 1, fields: 0 },
  fileFilter: (_req, file, cb) => cb(null, file.mimetype.startsWith('image/')),
}).single('avatar');

export const uploadAvatar: RequestHandler = (req, res, next) => {
  upload(req, res, err => {
    if (err || !req.file) {
      const tooLarge = err?.code === 'LIMIT_FILE_SIZE';
      res.status(tooLarge ? 413 : 400).json({
        error: tooLarge ? 'Avatar must be 5 MB or smaller' : 'Please upload one image',
      });
      return;
    }
    next();
  });
};

export async function renderAvatar(source: Buffer | string) {
  // Decode the full-size upload once, auto-orient and strip metadata.
  const avatar = await sharp(source, { limitInputPixels: 64_000_000 })
    .rotate().resize(512, 512, { fit: 'cover' }).png().toBuffer();
  const [header, icon, favicon] = await Promise.all([
    sharp(avatar).resize(80, 80).webp({ quality: 85 }).toBuffer(),
    sharp(avatar).resize(192, 192).png().toBuffer(),
    sharp(avatar).resize(32, 32).png().toBuffer(),
  ]);

  // A single 32-bit PNG entry in an ICO container.
  const directory = Buffer.from([
    0, 0, 1, 0, 1, 0, 32, 32, 0, 0, 1, 0, 32, 0, 0, 0, 0, 0, 22, 0, 0, 0,
  ]);
  directory.writeUInt32LE(favicon.length, 14);
  return { avatar, header, icon, favicon: Buffer.concat([directory, favicon]) };
}

export function saveAvatar(dataDir: string, files: Awaited<ReturnType<typeof renderAvatar>>) {
  const photosDir = path.join(dataDir, 'photos');
  const iconsDir = path.join(dataDir, 'icons');
  fs.mkdirSync(photosDir, { recursive: true });
  fs.mkdirSync(iconsDir, { recursive: true });
  fs.writeFileSync(path.join(photosDir, 'avatar.png'), files.avatar);
  fs.writeFileSync(path.join(photosDir, 'avatar-header.webp'), files.header);
  fs.writeFileSync(path.join(iconsDir, 'icon-192.png'), files.icon);
  fs.writeFileSync(path.join(iconsDir, 'icon-512.png'), files.avatar);
  fs.writeFileSync(path.join(iconsDir, 'apple-touch-icon.png'), files.icon);
  fs.writeFileSync(path.join(iconsDir, 'favicon.png'), files.avatar);
  fs.writeFileSync(path.join(iconsDir, 'favicon.ico'), files.favicon);
  return {
    avatarPath: '/photos/avatar.png',
    headerAvatarPath: '/photos/avatar-header.webp',
    avatarCacheBust: Date.now(),
    faviconPath: '/favicon.ico',
  };
}
