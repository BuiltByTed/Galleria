// Exercise the exact executable or Docker entrypoint used to migrate a release.
// No PM2 daemon, production data directory, or package installed in node_modules is needed.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('../', import.meta.url));
const image = process.env.GALLERIA_TEST_IMAGE;
const binary = path.resolve(process.env.GALLERIA_TEST_BINARY || path.join(root, 'backend/target/release/galleria'));

function fixture(t) {
  const dir = realpathSync(mkdtempSync(path.join(tmpdir(), 'galleria-cli-')));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const data = path.join(dir, 'private data');
  mkdirSync(data);
  const mounted = image ? '/data' : data;
  const database = path.join(data, 'gallery.db');
  const config = path.join(data, 'config.json');

  function run(command, { fail = false } = {}) {
    const result = image
      ? spawnSync('docker', [
        'run', '--rm', '--pull=never', '--network=none',
        '--user', `${process.getuid()}:${process.getgid()}`,
        '-v', `${data}:${mounted}`, '-e', `DATA_DIR=${mounted}`, image, command,
      ], { timeout: 30000, encoding: 'utf8' })
      : spawnSync(binary, [command], {
        cwd: dir, timeout: 30000, encoding: 'utf8',
        env: {
          PATH: process.env.PATH, HOME: dir, TMPDIR: dir,
          GALLERIA_ROOT: dir, DATA_DIR: 'private data', GALLERIA_INSTALL_ANALYTICS: 'false',
        },
      });
    assert.ifError(result.error);
    const detail = `${command} exited with ${result.status}: ${result.stderr}`;
    // Docker reserves 125–127 for failures to launch the entrypoint.
    if (fail) assert.ok(result.status > 0 && result.status < 125, detail);
    else assert.equal(result.status, 0, detail);
    return result.stdout.trim();
  }
  return { data, mounted, database, config, run };
}

test('data-dir resolves the configured mount and backup never creates a missing database', t => {
  const f = fixture(t);
  assert.equal(f.run('data-dir'), f.mounted);
  f.run('backup', { fail: true });
  assert.equal(existsSync(f.database), false);
});

test('repeated migration preserves existing albums, changes the default for newly created ones', t => {
  const f = fixture(t);
  const old = new DatabaseSync(f.database);
  try {
    old.exec(`
      CREATE TABLE albums (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        name TEXT NOT NULL UNIQUE,
        published BOOLEAN NOT NULL DEFAULT 1,
        created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
        updated_at DATETIME DEFAULT CURRENT_TIMESTAMP
      );
      INSERT INTO albums (id, name, published) VALUES (7, 'Public', 1), (8, 'Private', 0);
    `);
  } finally {
    old.close();
  }
  f.run('migrate');
  f.run('migrate');
  const current = new DatabaseSync(f.database);
  try {
    current.exec("INSERT INTO albums (name) VALUES ('New')");
    const albums = current.prepare('SELECT id, name, published FROM albums ORDER BY id').all();
    assert.deepEqual(albums.map(row => [row.id, row.name, row.published]), [
      [7, 'Public', 1], [8, 'Private', 0], [9, 'New', 0],
    ]);
    assert.deepEqual(current.prepare('PRAGMA foreign_key_check').all(), []);
    assert.equal(current.prepare('PRAGMA integrity_check').get().integrity_check, 'ok');
    assert.ok(current.prepare('PRAGMA table_info(share_links)').all().some(column => column.name === 'video_id'));
  } finally {
    current.close();
  }
});

test('backup before migration captures committed WAL data and keeps the source untouched', t => {
  const f = fixture(t);
  const config = JSON.stringify({ branding: { siteName: 'Original gallery' } });
  writeFileSync(f.config, config, { mode: 0o600 });
  const source = new DatabaseSync(f.database);
  try {
    source.exec(`
      PRAGMA journal_mode=WAL;
      PRAGMA wal_autocheckpoint=0;
      CREATE TABLE legacy (title TEXT);
      PRAGMA wal_checkpoint(TRUNCATE);
      INSERT INTO legacy VALUES ('Committed in WAL');
    `);
    assert.ok(statSync(f.database + '-wal').size > 0);
    const reported = f.run('backup');
    assert.equal(path.dirname(reported), path.join(f.mounted, 'backups'));
    const backup = path.join(f.data, 'backups', path.basename(reported));
    assert.equal(readFileSync(path.join(backup, 'config.json'), 'utf8'), config);
    assert.equal(readFileSync(f.config, 'utf8'), config);
    assert.equal(source.prepare("SELECT count(*) AS n FROM sqlite_schema WHERE name='users'").get().n, 0);
    source.exec("UPDATE legacy SET title='Changed after backup'");
    const snapshot = new DatabaseSync(path.join(backup, 'gallery.db'), { readOnly: true });
    try {
      assert.equal(snapshot.prepare('PRAGMA integrity_check').get().integrity_check, 'ok');
      assert.equal(snapshot.prepare('SELECT title FROM legacy').get().title, 'Committed in WAL');
    } finally {
      snapshot.close();
    }
    if (process.platform !== 'win32') {
      for (const file of ['config.json', 'gallery.db']) {
        assert.equal(statSync(path.join(backup, file)).mode & 0o077, 0);
      }
    }
  } finally {
    source.close();
  }
});

test('a corrupt database stops migration without replacing gallery storage', t => {
  const f = fixture(t);
  const broken = Buffer.alloc(4096, 0x42);
  writeFileSync(f.database, broken);
  f.run('migrate', { fail: true });
  assert.deepEqual(readFileSync(f.database), broken);
  assert.equal(existsSync(f.config), false);
});
