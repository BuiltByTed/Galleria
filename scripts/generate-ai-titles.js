#!/usr/bin/env node
/** Generate titles only for registered media. Never treat video posters as independent photos. */
import Database from 'better-sqlite3';
import fs from 'node:fs';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import OpenAI from 'openai';
import sharp from 'sharp';
import pLimit from 'p-limit';
import { dataDir, mediaPath } from './lib/files.js';
import { isImage } from './lib/image.js';

async function generate(openai, input, language) {
  const jpeg = await sharp(input).rotate()
    .resize(512, 512, { fit: 'inside', withoutEnlargement: true })
    .jpeg({ quality: 85 }).toBuffer();

  for (let attempt = 0; ; attempt++) {
    try {
      const response = await openai.chat.completions.create({
        model: 'gpt-4o-mini',
        messages: [{
          role: 'user',
          content: [
            { type: 'text', text: 'Generate a concise, descriptive 3-8 word image title in ' + language + '. Output only the title, with natural capitalization.' },
            { type: 'image_url', image_url: { url: 'data:image/jpeg;base64,' + jpeg.toString('base64'), detail: 'low' } }
          ]
        }],
        max_tokens: 50
      });
      const title = response.choices[0]?.message?.content?.trim().replace(/^["']|["']$/g, '').trim();
      if (!title) throw new Error('No title returned');
      return title;
    } catch (error) {
      if (error.status !== 429 || attempt >= 5) throw error;
      const retryAfter = Number(error.headers?.get?.('retry-after'));
      const wait = Math.min(120, Math.max(2 ** (attempt + 1), Math.ceil(retryAfter) || 0));
      for (let remaining = wait; remaining > 0; remaining--) {
        console.log('WAITING:' + remaining);
        await delay(1000);
      }
    }
  }
}

async function main(db) {
  const force = process.argv.includes('--force');
  const config = JSON.parse(fs.readFileSync(path.join(dataDir, 'config.json'), 'utf8'));
  const apiKey = config.openai?.apiKey?.trim();
  if (!apiKey) throw new Error('OpenAI API key not configured');
  const locale = config.branding?.language || 'en';
  const code = /^[a-z]{2}(-[a-z]{2})?$/i.test(locale) ? locale.slice(0, 2).toLowerCase() : 'en';
  const language = new Intl.DisplayNames(['en'], { type: 'language', fallback: 'none' }).of(code) ?? 'English';
  const openai = new OpenAI({ apiKey, timeout: 30000, maxRetries: 0 });
  const rows = db.prepare(
    'SELECT id, album, filename, title, media_type FROM image_metadata'
  ).all();
  // Video posters and JPEG originals can share a path in older galleries.
  const posterKey = (album, name) => JSON.stringify([album, name.toLowerCase()]);
  const posterCounts = new Map();
  for (const row of rows) {
    const name = row.media_type === 'video' ? row.filename.replace(/\.[^.]+$/, '.jpg') : row.filename;
    const key = posterKey(row.album, name);
    posterCounts.set(key, (posterCounts.get(key) ?? 0) + 1);
  }
  const items = rows.filter(row => force || !row.title?.trim());
  console.log('Found', items.length, 'images that need titles');

  const update = db.prepare(
    'UPDATE image_metadata SET title = ?, updated_at = CURRENT_TIMESTAMP WHERE id = ? AND album = ? AND filename = ? AND title IS ?'
  );
  const current = db.prepare(
    'SELECT 1 FROM image_metadata WHERE id = ? AND album = ? AND filename = ? AND title IS ?'
  );
  const limit = pLimit(2);
  let completed = 0;
  let processed = 0;
  let errors = 0;

  await Promise.all(items.map(({ id, album, filename, title, media_type }, index) =>
    limit(async () => {
      if (index > 0) await delay(300);
      try {
        if (!current.get(id, album, filename, title)) return;
        const original = mediaPath('photos', album, filename);
        const source = fs.statSync(original);
        if (!source.isFile()) throw new Error('Missing original');
        const video = media_type === 'video';
        if (video ? !/\.(mp4|mov|avi|mkv|webm)$/i.test(filename) : !isImage(filename)) {
          throw new Error('Invalid media type');
        }
        const poster = video ? filename.replace(/\.[^.]+$/, '.jpg') : filename;
        const thumbnail = mediaPath('optimized', 'thumbnail', album, poster);
        const ambiguous = posterCounts.get(posterKey(album, poster)) !== 1;
        if (video && ambiguous) throw new Error('Video poster is ambiguous');
        // Resize a photo locally when its preview is missing or stale. Never
        // send originals or private EXIF metadata to the provider.
        const preview = fs.statSync(thumbnail, { throwIfNoEntry: false });
        const usePreview = !ambiguous && preview?.isFile() && preview.mtimeMs >= source.mtimeMs;
        if (video && !preview?.isFile()) throw new Error('Missing poster');
        const input = video || usePreview ? thumbnail : original;
        const generated = await generate(openai, input, language);
        // An edit, move or deletion while awaiting the provider wins.
        if (update.run(generated, id, album, filename, title).changes) {
          processed++;
          console.log('TITLE_UPDATE:' + JSON.stringify({ album, filename, title: generated }));
        }
      } catch {
        // Provider error bodies can contain secrets or image data.
        errors++;
        console.error('Failed to generate title for media ID', id);
      } finally {
        completed++;
        const percent = Math.floor(completed / items.length * 100);
        console.log('[' + completed + '/' + items.length + '] (' + percent + '%)');
      }
    })
  ));
  console.log('Processed:', processed);
  console.log('Skipped:', rows.length - processed - errors);
  console.log('Errors:', errors);
  if (errors > 0) process.exitCode = 1;
}

const db = new Database(path.join(dataDir, 'gallery.db'), { fileMustExist: true });
try {
  await main(db);
} catch {
  console.error('Title generation failed. Check configuration and gallery storage.');
  process.exitCode = 1;
} finally {
  db.close();
}
