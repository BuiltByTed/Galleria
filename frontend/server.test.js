import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { copyFileSync, mkdtempSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import test from 'node:test';
import { setTimeout as pause } from 'node:timers/promises';
import vm from 'node:vm';

// Run real HTTP rendering against temporary assets without modifying the
// production dist directory or requiring a separate frontend build.
test('all HTML routes enforce the same privacy and escaping rules', { timeout: 15000 }, async t => {
  const directory = mkdtempSync(join(tmpdir(), 'galleria-render-'));
  const dist = join(directory, 'frontend', 'dist');
  mkdirSync(join(dist, 'albums-data'), { recursive: true });
  mkdirSync(join(directory, 'data'));
  for (const name of ['shared', 'node_modules', 'config']) {
    symlinkSync(new URL('../' + name, import.meta.url), join(directory, name), 'dir');
  }
  copyFileSync(new URL('../package.json', import.meta.url), join(directory, 'package.json'));
  for (const file of ['server.js', 'proxy.js', 'logger.js']) {
    copyFileSync(new URL(file, import.meta.url), join(directory, 'frontend', file));
  }
  copyFileSync(new URL('index.html', import.meta.url), join(dist, 'index.html'));
  writeFileSync(join(dist, 'albums-data', 'private.json'), 'private album');
  writeFileSync(join(dist, 'albums-data', 'homepage.json'), 'stale album');
  writeFileSync(join(directory, 'data', 'gallery.db'), '');
  writeFileSync(join(directory, 'data', 'config.json'), JSON.stringify({
    environment: { frontend: { siteUrl: 'https://photos.example.com' }, security: {} },
    branding: {
      siteName: 'Claire $& </script><script>broken</script>',
      customCSS: '/* </style><script>broken</script> */',
      language: 'fr',
    },
    analytics: { openobserve: { enabled: true, password: 'not-public' } },
  }));
  const shareToken = 'a'.repeat(64);
  const backend = http.createServer((req, res) => {
    res.setHeader('Content-Type', 'application/json');
    if (req.url === '/api/albums/homepage/photos-json') return res.end(JSON.stringify({ photos: [], shuffle: false }));
    assert.equal(req.headers.cookie, undefined);
    assert.equal(req.headers['x-meta-injection'], 'true');
    assert.equal(req.headers['x-forwarded-host'], 'api.example.com');
    assert.equal(req.headers['x-forwarded-proto'], 'https');
    const album = 'At sea';
    res.end(JSON.stringify({ album, photos: [{ id: album + '/boat.jpg', title: 'Light & water' }] }));
  });
  backend.listen(0, '127.0.0.1');
  await once(backend, 'listening');
  const child = spawn(process.execPath, ['frontend/server.js'], {
    cwd: directory, stdio: ['ignore', 'pipe', 'pipe'],
    env: {
      ...process.env, PORT: '0', HOST: '127.0.0.1', LOG_LEVEL: 'debug',
      DOMAIN: '', FRONTEND_DOMAIN: '', BACKEND_DOMAIN: '', API_URL: 'https://api.example.com', TRUSTED_PROXIES: 'loopback',
      BACKEND_INTERNAL_URL: 'http://127.0.0.1:' + backend.address().port,
      DATA_DIR: join(directory, 'data'),
    },
  });
  let logs = '';
  for (const stream of [child.stdout, child.stderr]) stream.on('data', chunk => { logs += chunk; });
  t.after(async () => {
    if (child.exitCode === null && child.signalCode === null) {
      child.kill();
      await once(child, 'exit');
    }
    backend.closeAllConnections();
    backend.close();
    rmSync(directory, { recursive: true, force: true });
  });
  let url;
  const lines = createInterface({ input: child.stdout });
  for await (const line of lines) {
    const address = line.match(/Server running on (127\.0\.0\.1:\d+)/);
    if (address) {
      url = 'http://' + address[1];
      break;
    }
  }
  assert.ok(url, logs);

  const nonces = new Set();
  for (const path of ['/', '/index.html', '/album/At%20sea', '/album/At%20sea?photo=boat.jpg',
    '/shared/' + shareToken, '/invite/token', '/reset-password/token', '/admin/login']) {
    const response = await fetch(url + path, { headers: { cookie: 'user=sensitive' } });
    assert.equal(response.status, 200);
    const page = await response.text();
    const csp = response.headers.get('content-security-policy');
    const nonce = csp.match(/script-src 'self' 'nonce-([^']+)'/)[1];
    assert.match(csp, /connect-src 'self' https:\/\/api\.example\.com/);
    assert.ok(!nonces.has(nonce));
    nonces.add(nonce);
    assert.ok(page.includes(`<script nonce="${nonce}">`));
    assert.match(response.headers.get('cache-control'), /no-store/);
    assert.doesNotMatch(page, /not-public|<script>broken|__RUNTIME_SITE_NAME__|__RUNTIME_SITE_URL__/);
    assert.match(page, /<html lang="fr"/);
    assert.match(page, /Claire \$&amp; &lt;\/script&gt;/);
    assert.match(page, /window\.__GALLERIA_ANALYTICS_ENABLED__ = true/);
    if (path.includes('?photo=')) {
      assert.match(page, /<title>Light &amp; water - At sea - Claire/);
      assert.match(page, /optimized\/thumbnail\/At%20sea\/boat.jpg/);
    } else if (path.startsWith('/album/')) {
      assert.match(page, /preview-grid\/album\/At%20sea/);
    }
    if (path === '/' || path.startsWith('/album/')) assert.match(page, /<style id="custom-css">/);
    if (/^\/(shared|invite|reset-password|admin)/.test(path)) {
      assert.doesNotMatch(page, /<style id="custom-css">/);
      assert.equal(response.headers.get('referrer-policy'), 'no-referrer');
      assert.match(response.headers.get('x-robots-tag'), /noindex/);
      assert.match(page, /<meta name="robots" content="noindex/);
    }
  }
  assert.ok(!logs.includes(shareToken));
  const invalid = await fetch(url, { headers: { 'x-forwarded-host': 'localhost.invalid' }, redirect: 'manual' });
  assert.equal(invalid.status, 400);
  assert.equal((await fetch(url + '/icon-192.png')).headers.get('content-type'), 'image/png');
  assert.equal((await fetch(url + '/albums-data/private.json')).status, 404);
  assert.deepEqual(await (await fetch(url + '/albums-data/homepage.json')).json(), { photos: [], shuffle: false });
  assert.equal((await fetch(url + '/homepage-prerendered.html')).status, 404);

  // A committed SQLite WAL update is enough to invalidate pre-rendered data.
  const marker = new Date().toISOString();
  writeFileSync(join(dist, 'homepage-prerendered.html'),
    `<script nonce="__GALLERIA_NONCE__">"old album"</script><!-- Pre-rendered at ${marker} -->`);
  const hit = await fetch(url);
  assert.equal(hit.headers.get('x-cache'), 'HIT');
  assert.doesNotMatch(await hit.text(), /__GALLERIA_NONCE__/);
  await pause(25);
  writeFileSync(join(directory, 'data', 'gallery.db-wal'), 'newer');
  assert.doesNotMatch(await (await fetch(url)).text(), /old album/);
});

test('service worker purges only obsolete gallery caches and never serves cached protected images', async () => {
  const events = {};
  const deleted = [];
  const context = {
    self: {
      addEventListener: (name, handler) => { events[name] = handler; },
      clients: { claim: async () => {} },
    },
    caches: {
      keys: async () => ['photo-site-v8', 'unrelated', 'photo-site-v9'],
      delete: async name => { deleted.push(name); },
    },
    URL,
    fetch: async (req, init) => {
      assert.equal(init.cache, 'no-cache');
      return { status: 403 };
    },
  };
  vm.runInNewContext(readFileSync(new URL('public/sw.js', import.meta.url), 'utf8'), context);
  let pending;
  events.activate({ waitUntil: promise => { pending = promise; } });
  await pending;
  assert.deepEqual(deleted, ['photo-site-v8', 'photo-site-v9']);
  events.fetch({
    request: { method: 'GET', url: 'https://photos.example.com/optimized/modal/test/file.jpg' },
    respondWith: promise => { pending = promise; },
  });
  assert.equal((await pending).status, 403);
});
