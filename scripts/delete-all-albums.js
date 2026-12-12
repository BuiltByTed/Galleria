#!/usr/bin/env node
/** Offline reset of registered albums. Never delete unregistered folders or branding. */
import fs from 'node:fs';
import path from 'node:path';
import Database from 'better-sqlite3';
import { dataDir, mediaPath } from './lib/files.js';

if (process.argv.length !== 3 || process.argv[2] !== '--confirm-delete-all-albums') {
  console.error('Stop the gallery and back up storage before running with --confirm-delete-all-albums.');
  process.exit(1);
}

const db = new Database(path.join(dataDir, 'gallery.db'), { fileMustExist: true });
const staging = fs.mkdtempSync(path.join(dataDir, '.delete-albums-'));
const moved = [];
try {
  db.transaction(() => {
    const albums = db.prepare('SELECT name FROM albums').pluck().all();
    for (const album of albums) {
      const directories = [
        mediaPath('photos', album),
        mediaPath('video', album),
        ...['thumbnail', 'modal', 'download'].map(size => mediaPath('optimized', size, album))
      ];
      for (const directory of directories) {
        const stat = fs.lstatSync(directory, { throwIfNoEntry: false });
        if (!stat) continue;
        if (!stat.isDirectory()) throw new Error('Unexpected album path type');
        const staged = path.join(staging, String(moved.length));
        fs.renameSync(directory, staged);
        moved.push({ directory, staged });
      }
    }
    db.exec('DELETE FROM image_metadata; DELETE FROM albums');
  }).immediate();
} catch (error) {
  for (const { directory, staged } of moved.reverse()) fs.renameSync(staged, directory);
  fs.rmdirSync(staging);
  throw error;
} finally {
  db.close();
}
fs.rmSync(staging, { recursive: true });
console.log('Cleared registered albums. Regenerate static data before restarting the gallery.');
