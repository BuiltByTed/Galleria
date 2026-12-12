#!/usr/bin/env node
/** Similar names alone are insufficient evidence for deleting media metadata. */
import path from 'node:path';
import fs from 'node:fs';
import Database from 'better-sqlite3';
import { dataDir, mediaPath } from './lib/files.js';

const apply = process.argv.includes('--apply');
const db = new Database(path.join(dataDir, 'gallery.db'), { fileMustExist: true, readonly: !apply });

try {
  const inspect = db.transaction(() => {
    const groups = new Map();
    for (const row of db.prepare('SELECT id, album, filename, title, description FROM image_metadata').iterate()) {
      const key = JSON.stringify([row.album, row.filename.toLowerCase().replace(/[- _]/g, '')]);
      if (!groups.has(key)) groups.set(key, []);
      groups.get(key).push(row);
    }

    for (const rows of groups.values()) {
      if (rows.length < 2) continue;
      console.log('Similar media IDs', rows.map(row => row.id).join(', '));
      const existing = rows.filter(row =>
        fs.lstatSync(mediaPath('photos', row.album, row.filename), { throwIfNoEntry: false })?.isFile());
      // Never guess between real files or remove unique titles/descriptions.
      if (existing.length !== 1) continue;
      const [keep] = existing;
      for (const row of rows) {
        if (row === keep || (row.title && row.title !== row.filename && row.title !== keep.title) ||
            (row.description && row.description !== keep.description)) continue;
        console.log(apply ? 'Removing stale record' : 'Would remove stale record with --apply', row.id);
        if (apply) db.prepare('DELETE FROM image_metadata WHERE id=?').run(row.id);
      }
    }
  });
  if (apply) inspect.immediate();
  else inspect();
} finally {
  db.close();
}
