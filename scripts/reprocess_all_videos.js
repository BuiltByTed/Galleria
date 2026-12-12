#!/usr/bin/env node
/** Run with node --import tsx. Keep the current video playable while encoding. */
import fs from 'node:fs';
import path from 'node:path';
import Database from 'better-sqlite3';
import { processVideo } from '../backend/src/utils/video-processor.ts';
import { hasPosterCollision, isVideoFilename, videoPosterFilename } from '../backend/src/utils/media-disk-cleanup.ts';
import { dataDir, mediaPath } from './lib/files.js';

const db = new Database(path.join(dataDir, 'gallery.db'), { readonly: true });
const videos = db.prepare("SELECT id, album, filename FROM image_metadata WHERE media_type='video' ORDER BY album, filename").all();
const stillRegistered = db.prepare("SELECT 1 FROM image_metadata WHERE id=? AND album=? AND filename=? AND media_type='video'");
const config = JSON.parse(fs.readFileSync(path.join(dataDir, 'config.json'), 'utf8'));
const video = config.environment?.optimization?.video;
if (Object.keys(video?.resolutions || {}).some(name => !/^\d{2,5}p$/.test(name))) {
  throw new Error('Invalid resolution name');
}

function publish(staging, album, filename) {
  const poster = videoPosterFilename(filename);
  const files = [
    ['video', album, filename],
    ['optimized', 'thumbnail', album, poster],
    ['optimized', 'modal', album, poster]
  ];
  const moves = [];
  function move(from, to) {
    fs.renameSync(from, to);
    moves.push({ from, to });
  }
  try {
    for (const parts of files) {
      const target = mediaPath(...parts);
      fs.mkdirSync(path.dirname(target), { recursive: true });
      if (fs.existsSync(target)) move(target, path.join(staging, 'old-' + moves.length));
      move(path.join(staging, ...parts), target);
    }
  } catch (err) {
    for (const { from, to } of moves.reverse()) fs.renameSync(to, from);
    throw err;
  }
}

let processed = 0;
let errors = 0;
let skipped = 0;
let cancelled = false;
// The API stops the whole job group, including ffmpeg. Give finally a
// chance to discard incomplete encodes rather than orphaning large files.
process.once('SIGTERM', () => { cancelled = true; });

for (const { id, album, filename } of videos) {
  let staging;
  let published = false;
  try {
    if (!isVideoFilename(filename)) throw new Error('Unsupported video filename');
    const source = mediaPath('photos', album, filename);
    const original = fs.statSync(source, { throwIfNoEntry: false });
    if (!original?.isFile()) {
      skipped++;
      continue;
    }
    staging = fs.mkdtempSync(path.join(dataDir, '.reprocess-'));
    fs.writeFileSync(path.join(staging, 'config.json'), JSON.stringify({
      environment: { optimization: { video } }
    }), { mode: 0o600 });

    console.log('Re-encoding', album, filename);
    let lastStage;
    let percent;
    await processVideo(source, album, filename, staging, progress => {
      const current = Math.floor(progress.progress / 25) * 25;
      if (progress.stage === lastStage && current === percent) return;
      lastStage = progress.stage;
      percent = current;
      console.log(lastStage, current + '%');
    });

    if (cancelled) break;
    const current = fs.statSync(source);
    if (current.ino !== original.ino || current.mtimeMs !== original.mtimeMs ||
        !stillRegistered.get(id, album, filename) || hasPosterCollision(path.dirname(source), filename)) {
      throw new Error('Media changed during encoding or has an ambiguous poster');
    }
    publish(staging, album, filename);
    published = true;
    processed++;
  } catch (err) {
    if (cancelled) break;
    console.error('Failed to reprocess video', id, err.message);
    errors++;
  } finally {
    // Retain old outputs for recovery in the event that rollback itself failed.
    if (staging) {
      if (published || !fs.readdirSync(staging).some(name => name.startsWith('old-'))) {
        fs.rmSync(staging, { recursive: true, force: true });
      } else {
        console.error('Unable to restore previous video. Retained recovery files in', staging);
      }
    }
  }
}

db.close();
console.log('Reprocessed:', processed);
console.log('Skipped:', skipped);
console.log('Errors:', errors);
if (errors || cancelled) process.exitCode = 1;
