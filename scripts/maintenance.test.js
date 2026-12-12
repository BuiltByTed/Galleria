import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import fs from 'node:fs';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';
import Database from 'better-sqlite3';
import sharp from 'sharp';

const root = fileURLToPath(new URL('../', import.meta.url));

function fixture(t) {
  const dir = fs.mkdtempSync(path.join(tmpdir(), 'galleria-maintenance-'));
  const data = path.join(dir, 'custom-data');
  fs.mkdirSync(data);
  const db = new Database(path.join(data, 'gallery.db'));
  t.after(() => {
    db.close();
    fs.rmSync(dir, { force: true, recursive: true });
  });
  const config = value => fs.writeFileSync(path.join(data, 'config.json'), JSON.stringify(value));
  const run = (script, args = [], success = true) => {
    const flags = script === 'reprocess_all_videos.js' ? ['--import', import.meta.resolve('tsx')] : [];
    const result = spawnSync(process.execPath, [...flags, path.resolve(root, 'scripts', script), ...args], {
      cwd: dir, env: { ...process.env, DATA_DIR: data }, encoding: 'utf8', timeout: 20000
    });
    assert.equal(result.status, success ? 0 : 1, result.stderr + result.stdout);
    return result.stdout;
  };
  return { run, dir, data, db, config };
}

test('backup snapshots committed WAL rows with private file permissions', t => {
  const { data, db, run } = fixture(t);
  db.pragma('journal_mode=WAL');
  db.exec("CREATE TABLE albums(name TEXT); INSERT INTO albums VALUES ('example')");
  run('backup-database.js');
  const backups = path.join(data, 'backups');
  const file = path.join(backups, fs.readdirSync(backups)[0]);
  assert.equal(fs.statSync(file).mode & 0o077, 0);
  const copy = new Database(file, { readonly: true });
  try {
    assert.equal(copy.prepare('SELECT name FROM albums').pluck().get(), 'example');
  } finally {
    copy.close();
  }
});

test('startup migrations work on a blank database and preserve branding', t => {
  const { db, data, config, run } = fixture(t);
  const branding = { primaryColor: '#aaffaa', secondaryColor: '#0affff', headerBlur: false };
  config({ branding });
  run('run-all-migrations.js');
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(data, 'config.json'))).branding, { ...branding, headerBlur: 0 });
  assert.equal(db.pragma('integrity_check', { simple: true }), 'ok');
});

test('legacy schema upgrades preserve links, scope, dependent data and indexes', t => {
  const { db, run } = fixture(t);
  db.exec([
    'CREATE TABLE albums(id INTEGER PRIMARY KEY, name TEXT UNIQUE, published BOOLEAN NOT NULL DEFAULT 1, show_on_homepage BOOLEAN DEFAULT 1, downloads_enabled INTEGER DEFAULT 1)',
    'CREATE TABLE image_metadata(id INTEGER PRIMARY KEY, filename TEXT)',
    'CREATE TABLE share_links(id INTEGER PRIMARY KEY, album TEXT REFERENCES albums(name) ON DELETE CASCADE, video_id INTEGER REFERENCES image_metadata(id) ON DELETE CASCADE, notified INTEGER DEFAULT 0)',
    'CREATE INDEX by_album ON share_links(album)',
    'CREATE TRIGGER revoke_moved_video_links AFTER DELETE ON image_metadata BEGIN DELETE FROM share_links WHERE video_id=old.id; END',
    'CREATE TABLE album_view_counts(album TEXT REFERENCES albums(name) ON DELETE CASCADE ON UPDATE CASCADE)',
    "INSERT INTO albums VALUES (1, 'public', 1, 1, 0)",
    "INSERT INTO image_metadata VALUES (7, 'movie.MP4')",
    "INSERT INTO share_links VALUES (1,'public',7,1)",
    "INSERT INTO album_view_counts VALUES ('public')"
  ].join(';'));
  run('run-all-migrations.js');
  run('run-all-migrations.js');
  assert.equal(db.prepare('SELECT media_type FROM image_metadata').pluck().get(), 'video');
  assert.equal(db.prepare('SELECT downloads_enabled FROM albums').pluck().get(), 0);
  db.exec("UPDATE albums SET name='renamed'; INSERT INTO albums (name) VALUES ('new')");
  assert.deepEqual(db.prepare('SELECT * FROM share_links').get(), { id: 1, album: 'renamed', video_id: 7, notified: 1 });
  assert.equal(db.prepare('SELECT album FROM album_view_counts').pluck().get(), 'renamed');
  assert.equal(db.prepare("SELECT published + show_on_homepage FROM albums WHERE name='new'").pluck().get(), 0);
  assert.ok(db.pragma('index_list(share_links)').some(index => index.name === 'by_album'));
  assert.equal(db.pragma('foreign_key_check').length, 0);
  db.exec('DELETE FROM image_metadata');
  assert.equal(db.prepare('SELECT count(*) FROM share_links').pluck().get(), 0);
});

test('cached HTML and JSON reflect current visibility and escape inline data', t => {
  const { db, dir, config, run } = fixture(t);
  // Isolate the scripts' output from any real frontend build.
  const dist = path.join(dir, 'frontend/dist');
  fs.mkdirSync(path.join(dist, 'albums-data'), { recursive: true });
  fs.mkdirSync(path.join(dir, 'scripts'));
  for (const file of ['generate-static-json.js', 'generate-homepage-html.js']) {
    fs.copyFileSync(path.join(root, 'scripts', file), path.join(dir, 'scripts', file));
  }
  fs.writeFileSync(path.join(dir, 'package.json'), '{"type":"module"}');
  for (const folder of ['scripts/lib', 'shared', 'node_modules']) {
    fs.symlinkSync(path.join(root, folder), path.join(dir, folder), 'dir');
  }
  fs.writeFileSync(path.join(dist, 'index.html'), '<head><title>Galleria</title><script type="module"></script></head>');
  const title = "Sky $& $' </script><b>night</b>";
  config({
    branding: { siteName: title, customCSS: '</style><b>bad</b>', shuffleHomepage: false },
    externalLinks: [{ title, url: '/home' }],
    openai: { apiKey: 'never-public' }
  });
  db.exec([
    'CREATE TABLE albums(name TEXT, published INTEGER, folder_id INTEGER, show_on_homepage INTEGER, downloads_enabled INTEGER)',
    'CREATE TABLE album_folders(id INTEGER, name TEXT, published INTEGER)',
    'CREATE TABLE image_metadata(album TEXT, filename TEXT, title TEXT, description TEXT, media_type TEXT, sort_order INTEGER)',
    "INSERT INTO albums VALUES ('public',1,1,1,0),('secret',0,NULL,1,1),('hidden',1,2,1,1),('../escape',1,NULL,1,1)",
    "INSERT INTO album_folders VALUES (1,'Visible',1),(2,'Private',0)",
    "INSERT INTO image_metadata SELECT name, name||'.jpg', name, NULL, 'photo', 0 FROM albums"
  ].join(';'));
  db.prepare("UPDATE image_metadata SET title=? WHERE album='public'").run(title);
  fs.writeFileSync(path.join(dist, 'albums-data/secret.json'), '[]');
  run(path.join(dir, 'scripts/generate-static-json.js'));
  assert.equal(fs.existsSync(path.join(dist, 'escape.json')), false);
  assert.equal(fs.existsSync(path.join(dist, 'albums-data/secret.json')), false);
  const homepage = path.join(dist, 'albums-data/homepage.json');
  assert.deepEqual(JSON.parse(fs.readFileSync(homepage)), {
    shuffle: false, photos: [['public.jpg', title, 'public', 0, null, 0]]
  });
  fs.writeFileSync(homepage, '{"photos":[["stale.jpg"]]}');
  run(path.join(dir, 'scripts/generate-homepage-html.js'));
  const html = fs.readFileSync(path.join(dist, 'homepage-prerendered.html'), 'utf8');
  assert.doesNotMatch(html, /never-public|stale\.jpg|hidden\.jpg|secret\.jpg|<b>|Private/);
  assert.match(html, /<script nonce="__GALLERIA_NONCE__">/);
  assert.match(html, /Visible/);
  assert.ok(html.includes(title.replaceAll('<', '\\u003c')));
});

test('optimizer scopes requests to an album, preserves format and fails on corrupt input', async t => {
  const { data, run, config } = fixture(t);
  config({ environment: {} });
  const image = await sharp({ create: { width: 12, height: 15, channels: 4, background: '#abcdef' } }).webp().toBuffer();
  for (const album of ['first', 'second']) {
    fs.mkdirSync(path.join(data, 'photos', album), { recursive: true });
    fs.writeFileSync(path.join(data, 'photos', album, 'test.webp'), image);
  }
  run('optimize_all_images.js', ['--album', 'first']);
  assert.equal(fs.existsSync(path.join(data, 'optimized/thumbnail/second')), false);
  const output = path.join(data, 'optimized/thumbnail/first/test.webp');
  assert.equal((await sharp(output).metadata()).format, 'webp');
  const before = fs.readFileSync(output);
  fs.writeFileSync(path.join(data, 'photos/first/test.webp'), 'invalid image');
  run('optimize_all_images.js', ['--force'], false);
  assert.deepEqual(fs.readFileSync(output), before);
});

test('administrative checks load TypeScript and use configured storage', t => {
  const { data, run } = fixture(t);
  assert.match(run('check-album-milestones.js'), /Check complete/);
  run('check-version-update.js');
  assert.ok(fs.existsSync(path.join(data, '.last-version')));
  assert.match(run('check-disk-space.js'), /Gallery storage remaining/);
});

test('forced playlist regeneration updates bitrate and tolerates unavailable dimensions', t => {
  const { data, config, run } = fixture(t);
  const resolutions = { '720p': { enabled: true, height: 720, videoBitrate: '2.5M', audioBitrate: '128k' } };
  config({ environment: { optimization: { video: { resolutions } } } });
  const movie = path.join(data, 'video/Album/Movie.mp4');
  fs.mkdirSync(path.join(movie, '720p'), { recursive: true });
  const master = path.join(movie, 'master.m3u8');
  fs.writeFileSync(master, 'old');
  fs.writeFileSync(path.join(movie, '720p/playlist.m3u8'), '#EXTM3U');
  run('generate-master-playlists.js');
  assert.equal(fs.readFileSync(master, 'utf8'), 'old');
  run('generate-master-playlists.js', ['--force']);
  assert.match(fs.readFileSync(master, 'utf8'), /BANDWIDTH=2628000\n720p\/playlist\.m3u8/);
});

test('failed re-encoding retains existing playlists and thumbnails', t => {
  const { data, db, config, run } = fixture(t);
  config(JSON.parse(fs.readFileSync(path.join(root, 'config/config.defaults.json'))));
  db.exec("CREATE TABLE image_metadata(id INTEGER PRIMARY KEY, album TEXT, filename TEXT, media_type TEXT); INSERT INTO image_metadata VALUES (1, 'Album', 'Movie.mp4', 'video')");
  for (const relative of ['photos/Album/Movie.mp4', 'video/Album/Movie.mp4/master.m3u8', 'optimized/thumbnail/Album/Movie.jpg']) {
    const target = path.join(data, relative);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, 'fixture');
  }
  assert.match(run('reprocess_all_videos.js', [], false), /Errors: 1/);
  assert.equal(fs.readFileSync(path.join(data, 'video/Album/Movie.mp4/master.m3u8'), 'utf8'), 'fixture');
  assert.equal(fs.readFileSync(path.join(data, 'optimized/thumbnail/Album/Movie.jpg'), 'utf8'), 'fixture');
  assert.ok(!fs.readdirSync(data).some(name => name.startsWith('.reprocess-')));
});

test('offline normalization rolls back on collision and duplicate cleanup preserves real files', t => {
  const { data, db, run } = fixture(t);
  const album = path.join(data, 'photos/Test');
  fs.mkdirSync(album, { recursive: true });
  db.exec('CREATE TABLE image_metadata(id INTEGER PRIMARY KEY, album TEXT, filename TEXT, title TEXT, description TEXT, updated_at TEXT)');
  for (const file of ['One-Two.jpg', 'A-B.jpg', 'A B.jpg']) {
    fs.writeFileSync(path.join(album, file), file);
    db.prepare("INSERT INTO image_metadata(album, filename) VALUES ('Test', ?)").run(file);
  }
  run('normalize-all-filenames.js', [], false);
  run('normalize-all-filenames.js', ['--apply'], false);
  assert.equal(fs.readFileSync(path.join(album, 'One-Two.jpg'), 'utf8'), 'One-Two.jpg');
  assert.equal(db.prepare('SELECT filename FROM image_metadata WHERE id=1').pluck().get(), 'One-Two.jpg');
  run('fix-duplicate-images.js', ['--apply']);
  assert.equal(db.prepare('SELECT count(*) FROM image_metadata').pluck().get(), 3);
});

test('album reset requires explicit confirmation and preserves unrelated storage', t => {
  const { data, db, run } = fixture(t);
  db.exec("CREATE TABLE albums(name TEXT); CREATE TABLE image_metadata(album TEXT); INSERT INTO albums VALUES ('Test')");
  const album = path.join(data, 'photos/Test');
  const other = path.join(data, 'photos/Other');
  for (const dir of [album, other]) fs.mkdirSync(dir, { recursive: true });
  run('delete-all-albums.js', [], false);
  assert.ok(fs.existsSync(album));
  assert.equal(db.prepare('SELECT count(*) FROM albums').pluck().get(), 1);
  run('delete-all-albums.js', ['--confirm-delete-all-albums']);
  assert.equal(fs.existsSync(album), false);
  assert.ok(fs.existsSync(other));
  assert.equal(db.prepare('SELECT count(*) FROM albums').pluck().get(), 0);
});

test('bulk titles use the registered video row and keep concurrent edits', async t => {
  const { dir, data, db, config, run } = fixture(t);
  config({ openai: { apiKey: 'local-fixture' } });
  // Standalone fixture imports a local provider stub. No API or network access.
  const script = path.join(dir, 'generate-ai-titles.js');
  fs.copyFileSync(path.join(root, 'scripts/generate-ai-titles.js'), script);
  fs.symlinkSync(path.join(root, 'scripts/lib'), path.join(dir, 'lib'), 'dir');
  fs.writeFileSync(path.join(dir, 'package.json'), '{"type":"module"}');
  const provider = path.join(dir, 'node_modules/openai');
  fs.mkdirSync(provider, { recursive: true });
  for (const dep of ['better-sqlite3', 'sharp', 'p-limit']) {
    fs.symlinkSync(path.join(root, 'node_modules', dep), path.join(dir, 'node_modules', dep), 'dir');
  }
  fs.writeFileSync(path.join(provider, 'package.json'), '{"type":"module","exports":"./index.js"}');
  fs.writeFileSync(path.join(provider, 'index.js'), [
    "import Database from 'better-sqlite3';",
    'export default class Stub {',
    '  chat = { completions: { async create({messages}) {',
    "    if (!messages[0].content[1].image_url.url.startsWith('data:image/jpeg;base64,')) throw new Error();",
    "    const db = new Database(process.env.DATA_DIR + '/gallery.db');",
    "    db.exec(\"UPDATE image_metadata SET title='Manual' WHERE id=2\"); db.close();",
    "    return {choices:[{message:{content:'Late afternoon'}}]};",
    '  } } };',
    '}'
  ].join('\n'));
  db.exec([
    'CREATE TABLE image_metadata(id INTEGER PRIMARY KEY, album TEXT, filename TEXT, title TEXT, media_type TEXT, updated_at TEXT)',
    "INSERT INTO image_metadata VALUES (1, 'Test', 'Clip.mp4', '', 'video', NULL), (2, 'Test', 'Photo.png', NULL, 'photo', NULL)"
  ].join(';'));
  fs.mkdirSync(path.join(data, 'photos/Test'), { recursive: true });
  fs.mkdirSync(path.join(data, 'optimized/thumbnail/Test'), { recursive: true });
  fs.writeFileSync(path.join(data, 'photos/Test/Clip.mp4'), 'unreadable original video');
  const image = sharp({ create: { width: 16, height: 16, channels: 3, background: '#abc' } });
  await image.clone().jpeg().toFile(path.join(data, 'optimized/thumbnail/Test/Clip.jpg'));
  await image.clone().png().toFile(path.join(data, 'photos/Test/Photo.png'));
  run(script);
  assert.deepEqual(db.prepare('SELECT filename, title FROM image_metadata ORDER BY id').all(), [
    { filename: 'Clip.mp4', title: 'Late afternoon' }, { filename: 'Photo.png', title: 'Manual' }
  ]);
});
