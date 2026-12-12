// Run copies against disposable data with process, network and npm stand-ins.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { gzipSync } from 'node:zlib';

const root = fileURLToPath(new URL('../', import.meta.url));

function fixture(t) {
  const dir = mkdtempSync(path.join(tmpdir(), 'galleria-package-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  for (const sub of ['bin', 'scripts', 'data', 'frontend', 'backend']) mkdirSync(path.join(dir, sub));
  for (const file of ['restart.sh', 'test-setup-wizard.sh', 'start-docker.sh', 'ecosystem.docker.cjs',
    'ecosystem.local.cjs', 'scripts/download-geoip.sh']) copyFileSync(path.join(root, file), path.join(dir, file));
  // Resolve dotenv locally even when the host uses a different workspace path.
  mkdirSync(path.join(dir, 'node_modules'));
  symlinkSync(path.join(root, 'node_modules/dotenv'), path.join(dir, 'node_modules/dotenv'), 'dir');
  const write = (name, text) => writeFileSync(path.join(dir, name), text, { mode: 0o700 });
  const read = name => readFileSync(path.join(dir, name), 'utf8');
  const stub = (name, source) => write('bin/' + name, '#!/bin/sh\nset -eu\n' + source + '\n');
  const run = (file, extra = {}) => spawnSync('bash', [file], {
    cwd: dir,
    encoding: 'utf8',
    timeout: 20000,
    env: {
      PATH: [path.join(dir, 'bin'), path.dirname(process.execPath), '/usr/bin', '/bin'].join(':'),
      DATA_DIR: path.join(dir, 'data'),
      TMPDIR: dir,
      HOME: dir,
      PM2_HOME: path.join(dir, '.pm2'),
      ...extra,
    },
  });
  stub('curl', 'exit 42');
  for (const command of ['pm2', 'pm2-runtime', 'npm']) stub(command, 'echo "$0 $*" >> calls');
  return { dir, read, write, stub, run };
}

test('restart refuses a PM2 name belonging to a different checkout', t => {
  const f = fixture(t);
  f.stub('pm2', `case "$1" in
    ping) ;;
    jlist) echo '[{"name":"backend","pm_id":7,"pm2_env":{"pm_cwd":"/another/backend"}}]' ;;
    *) echo "$*" >> calls ;;
  esac`);
  const result = f.run('restart.sh');
  assert.equal(result.status, 1);
  assert.match(result.stderr, /PM2 name conflict/);
  assert.equal(existsSync(path.join(f.dir, 'calls')), false);
});

test('PM2 preserves same-origin setup and normalizes a custom data directory', t => {
  const f = fixture(t);
  f.write('.env', 'DATA_DIR="private data"\nDOMAIN=https://photos.example.com\n');
  f.write('inspect.cjs', 'console.log(JSON.stringify(require("./ecosystem.local.cjs").apps))');
  f.write('inspect.sh', 'node inspect.cjs');
  const result = f.run('inspect.sh', { DATA_DIR: undefined });
  assert.equal(result.status, 0, result.stderr);
  const apps = JSON.parse(result.stdout);
  assert.equal(apps.length, 2);
  for (const app of apps) {
    assert.equal(app.env.DOMAIN, 'https://photos.example.com');
    assert.equal(app.env.API_URL, '');
    assert.equal(app.env.DATA_DIR, path.join(f.dir, 'private data'));
    assert.equal(app.autorestart, true);
  }
});

test('setup wizard test uses disposable storage and leaves PM2 and existing data untouched', t => {
  const f = fixture(t);
  f.write('data/config.json', 'existing');
  f.write('package-lock.json', 'locked');
  f.stub('npm', 'test "$*" = "run dev"\necho "$DATA_DIR" > wizard-dir\ntest -d "$DATA_DIR"\ntest ! -e "$DATA_DIR/config.json"');
  const result = f.run('test-setup-wizard.sh');
  assert.equal(result.status, 0, result.stderr);
  assert.equal(f.read('data/config.json'), 'existing');
  assert.equal(f.read('package-lock.json'), 'locked');
  assert.equal(existsSync(f.read('wizard-dir').trim()), false);
  assert.equal(existsSync(path.join(f.dir, 'calls')), false);
});

test('failed migrations stop Docker startup before caches and workers', t => {
  const f = fixture(t);
  f.write('scripts/run-all-migrations.js', 'process.exit(9)');
  const result = f.run('start-docker.sh');
  assert.equal(result.status, 9, result.stderr);
  assert.equal(existsSync(path.join(f.dir, 'calls')), false);
});

test('partial GeoIP downloads are discarded and a complete retry is installed', t => {
  const f = fixture(t);
  f.write('partial.gz', gzipSync('city').subarray(0, -1));
  f.write('complete.gz', gzipSync('city'));
  f.stub('curl', 'for dest do :; done\ncp "$INPUT" "$dest"');
  assert.equal(f.run('scripts/download-geoip.sh', { INPUT: 'partial.gz' }).status, 0);
  assert.equal(existsSync(path.join(f.dir, 'data/GeoLite2-City.mmdb')), false);
  assert.equal(f.run('scripts/download-geoip.sh', { INPUT: 'complete.gz' }).status, 0);
  assert.equal(f.read('data/GeoLite2-City.mmdb'), 'city');
});

test('restart replaces only owned PM2 workers and checks the proxied API before saving', t => {
  const f = fixture(t);
  f.write('data/GeoLite2-City.mmdb', 'test');
  f.write('data/config.json', '{}');
  f.write('data/gallery.db', 'test');
  f.write('.env', 'EXAMPLE=$(touch env-was-executed)\n');
  for (const file of ['validate-translations', 'run-all-migrations', 'generate-homepage-html', 'check-version-update']) {
    f.write('scripts/' + file + '.js', '');
  }
  const workers = [
    { name: 'backend', pm_id: 3, pm2_env: { pm_cwd: path.join(f.dir, 'backend'), status: 'online' } },
    { name: 'frontend', pm_id: 7, pm2_env: { pm_cwd: path.join(f.dir, 'frontend'), status: 'online' } },
    { name: 'another-service', pm_id: 11, pm2_env: { pm_cwd: '/elsewhere', status: 'online' } },
  ];
  f.write('workers.json', JSON.stringify(workers));
  f.stub('pm2', 'if [ "$1" = jlist ]; then cat workers.json; else echo "$*" >> events; fi');
  f.stub('curl', 'echo "$*" >> events\necho \'{"status":"ok"}\'');
  const result = f.run('restart.sh');
  assert.equal(result.status, 0, result.stderr);
  assert.equal(existsSync(path.join(f.dir, 'env-was-executed')), false);
  assert.match(f.read('events'), /^ping\ndelete 3\ndelete 7\nstart ecosystem\.config\.cjs\n[^\n]*127\.0\.0\.1:3000\/api\/health\nsave\n$/);
});

test('Docker startup migrates, refreshes data, then hands off to the process supervisor', t => {
  const f = fixture(t);
  f.write('data/GeoLite2-City.mmdb', 'test');
  f.write('data/config.json', '{}');
  f.write('data/gallery.db', 'test');
  for (const file of ['run-all-migrations', 'generate-static-json', 'generate-homepage-html']) {
    f.write('scripts/' + file + '.js', "require('node:fs').appendFileSync('events', '" + file + "\\n')");
  }
  f.stub('pm2-runtime', 'echo "$*" >> events');
  const result = f.run('start-docker.sh');
  assert.equal(result.status, 0, result.stderr);
  assert.equal(f.read('events'), 'run-all-migrations\ngenerate-static-json\ngenerate-homepage-html\nstart ecosystem.config.cjs\n');
});
