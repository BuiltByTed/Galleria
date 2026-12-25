import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import Database from 'better-sqlite3';

for (const mounted of [true, false]) {
  test(`title backfill uses ${mounted ? 'DATA_DIR' : 'the default project data directory'}`, t => {
    // Copy both scripts so even a broken fallback cannot reach a real gallery.
    const root = mkdtempSync(path.join(tmpdir(), 'galleria-titles-'));
    t.after(() => rmSync(root, { recursive: true, force: true }));
    const scripts = path.join(root, 'app', 'scripts');
    const data = mounted ? path.join(root, 'mounted data') : path.join(root, 'app', 'data');
    const album = path.join(data, 'optimized', 'thumbnail', 'Trip');
    mkdirSync(scripts, { recursive: true });
    mkdirSync(album, { recursive: true });
    symlinkSync(fileURLToPath(new URL('../node_modules', import.meta.url)), path.join(root, 'node_modules'), 'junction');
    writeFileSync(path.join(data, 'config.json'), JSON.stringify({ openai: { apiKey: 'test-only' } }));
    writeFileSync(path.join(album, 'view.jpg'), 'synthetic image');
    writeFileSync(path.join(album, 'lake.jpg'), 'already titled');
    const db = new Database(path.join(data, 'gallery.db'));
    db.exec(`
      CREATE TABLE albums (name TEXT, published INTEGER, show_on_homepage INTEGER, sort_order INTEGER);
      INSERT INTO albums VALUES ('Trip', 1, 1, 0);
      CREATE TABLE image_metadata (
        album TEXT, filename TEXT, title TEXT, description TEXT, updated_at DATETIME,
        media_type TEXT DEFAULT 'photo', sort_order INTEGER DEFAULT 0, UNIQUE(album, filename)
      );
      INSERT INTO image_metadata (album, filename, title)
        VALUES ('Trip', 'view.jpg', NULL), ('Trip', 'lake.jpg', 'My own title');
    `);
    db.close();

    // Exercise the real SDK and SQLite code without sending a network request.
    const stub = path.join(root, 'offline.mjs');
    writeFileSync(stub, `
      globalThis.fetch = async () => Response.json({
        choices: [{ message: { content: 'Lakeside Sunset' } }]
      });
    `);
    function run(name) {
      const cli = path.join(scripts, name + '.mjs');
      copyFileSync(new URL('./' + name + '.js', import.meta.url), cli);
      const env = { OPENAI_BASE_URL: 'http://127.0.0.1:1/v1' };
      if (mounted) env.DATA_DIR = data;
      const result = spawnSync(process.execPath, ['--import', stub, cli], {
        cwd: root, env, encoding: 'utf8', timeout: 15000
      });
      assert.equal(result.status, 0, result.stderr || result.error?.message);
      return result.stdout;
    }

    const output = run('generate-ai-titles');
    assert.match(output, /Processed: 1/);
    assert.match(output, /Skipped: 1/);
    assert.match(output, /Errors: 0/);
    assert.match(run('generate-ai-titles'), /No images to process!/);

    // The backend refreshes public album JSON on completion.
    run('generate-static-json');
    const file = path.join(root, 'app', 'frontend', 'dist', 'albums-data', 'Trip.json');
    const photos = JSON.parse(readFileSync(file, 'utf8'));
    assert.deepEqual(photos.map(([name, title]) => [name, title]), [
      ['lake.jpg', 'My own title'], ['view.jpg', 'Lakeside Sunset']
    ]);
  });
}
