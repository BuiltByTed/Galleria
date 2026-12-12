import fs from 'node:fs';
import path from 'node:path';
import Database from 'better-sqlite3';
import { dataDir, mediaPath } from './files.js';

const video = /\.(mp4|mov|avi|mkv|webm)$/i;
const poster = name => name.replace(video, '.jpg');

function assets(album, filename) {
  const files = [mediaPath('photos', album, filename)];
  for (const size of ['thumbnail', 'modal', 'download']) {
    files.push(mediaPath('optimized', size, album, poster(filename)));
  }
  if (video.test(filename)) files.push(mediaPath('video', album, filename));
  return files;
}

// For offline repairs, preview by default. Move files and metadata together,
// reverting completed moves if a later rename or the SQLite commit fails.
export function renameMedia(transform, { originalsAlreadyRenamed = false } = {}) {
  const apply = process.argv.includes('--apply');
  const db = new Database(path.join(dataDir, 'gallery.db'), { readonly: !apply, fileMustExist: true });
  const moved = [];
  let changes = 0;
  try {
    const repair = db.transaction(() => {
      const rows = db.prepare('SELECT id, album, filename FROM image_metadata').all();
      const update = db.prepare('UPDATE image_metadata SET filename=?, updated_at=CURRENT_TIMESTAMP WHERE id=?');
      const disk = new Map();
      for (const { id, album, filename } of rows) {
        if (!disk.has(album)) {
          const files = fs.readdirSync(mediaPath('photos', album), { withFileTypes: true })
            .filter(entry => entry.isFile()).map(entry => entry.name);
          disk.set(album, new Set(files));
        }
        const files = disk.get(album);
        const next = transform(filename, files);
        if (next === filename) continue;
        if (!next || next.startsWith('.') || path.extname(next).toLowerCase() !== path.extname(filename).toLowerCase()) {
          throw new Error('Invalid filename for media ID ' + id);
        }
        if (!files.has(originalsAlreadyRenamed ? next : filename)) throw new Error('Missing original for media ID ' + id);
        const target = poster(next).toLowerCase();
        for (const other of files) {
          if (other !== filename && !(originalsAlreadyRenamed && other === next) &&
              (poster(other).toLowerCase() === target || poster(other).toLowerCase() === poster(filename).toLowerCase())) {
            throw new Error('Filename or poster collision for media ID ' + id);
          }
        }
        const sources = assets(album, filename);
        const destinations = assets(album, next);
        console.log('Rename', album, filename, '=>', next);
        for (let i = originalsAlreadyRenamed ? 1 : 0; i < sources.length; i++) {
          const source = sources[i];
          const destination = destinations[i];
          if (source === destination || !fs.existsSync(source)) continue;
          if (fs.existsSync(destination)) throw new Error('Destination exists for media ID ' + id);
          if (apply) {
            fs.renameSync(source, destination);
            moved.push({ source, destination });
          }
        }
        if (apply) update.run(next, id);
        files.delete(filename);
        files.add(next);
        changes++;
      }
    });
    if (apply) repair.immediate();
    else repair();
    console.log(changes, apply ? 'renamed. Regenerate gallery caches.' : 'pending. Run offline with --apply to rename.');
  } catch (err) {
    for (const { source, destination } of moved.reverse()) fs.renameSync(destination, source);
    throw err;
  } finally {
    db.close();
  }
}
