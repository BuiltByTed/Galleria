#!/usr/bin/env node
/** Publish only current public albums. Read their visibility and media together. */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import Database from 'better-sqlite3';
import { dataDir, writeAtomic } from './lib/files.js';
import { albumReader, homepagePhotos, publicGallery } from './lib/public-gallery.js';

const outputDir = fileURLToPath(new URL('../frontend/dist/albums-data/', import.meta.url));

function writeJSON(filename, data) {
  writeAtomic(path.join(outputDir, filename), JSON.stringify(data), 0o644);
}

function generate(db) {
  const config = JSON.parse(fs.readFileSync(path.join(dataDir, 'config.json'), 'utf8'));
  const { albums } = publicGallery(db);
  const names = new Set(albums.map(a => a.name));
  const readAlbum = albumReader(db);
  const photos = [];

  fs.mkdirSync(outputDir, { recursive: true });
  if (fs.lstatSync(outputDir).isSymbolicLink()) throw new Error('Invalid output directory');
  const indexes = new Set(['homepage.json', 'albums-list.json', '_metadata.json']);
  for (const file of fs.readdirSync(outputDir)) {
    if (file.endsWith('.json') && !indexes.has(file) && !names.has(file.slice(0, -5))) {
      fs.unlinkSync(path.join(outputDir, file));
    }
  }

  for (const album of albums) {
    const images = readAlbum(album);
    writeJSON(album.name + '.json', images);
    if (album.show_on_homepage === 1) {
      for (const photo of homepagePhotos(album, images)) photos.push(photo);
    }
  }

  writeJSON('homepage.json', { shuffle: config.branding?.shuffleHomepage ?? true, photos });
  writeJSON('albums-list.json', [...names]);
  writeJSON('_metadata.json', {
    generatedAt: new Date().toISOString(), albumCount: names.size, albums: [...names]
  });
  console.log('Generated public JSON for', names.size, 'albums');
}

const db = new Database(path.join(dataDir, 'gallery.db'), { readonly: true });
try {
  db.transaction(generate)(db);
} finally {
  db.close();
}
