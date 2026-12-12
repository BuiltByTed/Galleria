import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const defaults = fileURLToPath(new URL('../config/icons/', import.meta.url));
export const iconNames = Object.freeze([
  'apple-touch-icon.png', 'icon-192.png', 'icon-512.png', 'favicon.ico', 'favicon.png',
]);

export function findIcon(filename, dataDir, dist) {
  if (!iconNames.includes(filename)) return undefined;
  const uploaded = path.join(dataDir, 'icons');
  const directories = [uploaded, dist, defaults];
  for (const directory of directories) {
    const name = directory === defaults && filename.startsWith('favicon') ? 'icon-192.png' : filename;
    const file = path.join(directory, name);
    if (fs.lstatSync(directory, { throwIfNoEntry: false })?.isDirectory() &&
        fs.lstatSync(file, { throwIfNoEntry: false })?.isFile()) return file;
  }
}

export function getManifest(siteName) {
  return {
    name: siteName,
    short_name: siteName,
    description: `Photography portfolio by ${siteName}`,
    start_url: '/',
    display: 'standalone',
    background_color: '#000000',
    theme_color: '#000000',
    icons: [
      { src: '/icon-192.png', sizes: '192x192', type: 'image/png', purpose: 'any' },
      { src: '/icon-512.png', sizes: '512x512', type: 'image/png', purpose: 'any' },
      { src: '/icon-512.png', sizes: '512x512', type: 'image/png', purpose: 'maskable' },
    ],
  };
}
