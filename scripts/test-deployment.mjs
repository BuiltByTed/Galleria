// Real HTTP regression tests for the Rust executable or GALLERIA_TEST_IMAGE.
// All mutable state, including the gallery and its sessions, is disposable.
import assert from 'node:assert/strict';
import test from 'node:test';
import { spawn, execFileSync } from 'node:child_process';
import { once } from 'node:events';
import { cpSync, mkdtempSync, writeFileSync, readFileSync, mkdirSync, rmSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import net from 'node:net';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import { setTimeout as pause } from 'node:timers/promises';

const root = fileURLToPath(new URL('../', import.meta.url));
const image = process.env.GALLERIA_TEST_IMAGE;
const binary = path.resolve(process.env.GALLERIA_TEST_BINARY || path.join(root, 'backend/target/release/galleria'));
const png = readFileSync(path.join(root, 'config/icons/icon-192.png'));
// An 8 × 8 JPEG used as the already-transcoded poster for the video sharing test.
const jpg = Buffer.from('/9j/4AAQSkZJRgABAgAAAQABAAD//gAQTGF2YzYxLjE5LjEwMQD/2wBDAAgEBAQEBAUFBQUFBQYGBgYGBgYGBgYGBgYHBwcICAgHBwcGBgcHCAgICAkJCQgICAgJCQoKCgwMCwsODg4RERT/xABMAAEBAAAAAAAAAAAAAAAAAAAABwEBAQAAAAAAAAAAAAAAAAAABQcQAQAAAAAAAAAAAAAAAAAAAAARAQAAAAAAAAAAAAAAAAAAAAD/wAARCAAIAAgDASIAAhEAAxEA/9oADAMBAAIRAxEAPwCOAL+Lf//Z', 'base64');

// Keep requests on the fixture even if a server accidentally redirects to a public URL.
const request = (url, options = {}) => fetch(url, { signal: AbortSignal.timeout(15000), ...options, redirect: 'manual' });

async function ports() {
  const servers = [net.createServer(), net.createServer()];
  try {
    for (const server of servers) {
      await new Promise((resolve, reject) => {
        server.once('error', reject);
        server.listen(0, '127.0.0.1', resolve);
      });
    }
    return servers.map(server => server.address().port);
  } finally {
    for (const server of servers) server.close();
  }
}

// Never load a developer's .env, pre-rendered HTML or album snapshots.
function copyRuntime(app) {
  for (const file of ['config/config.defaults.json', 'config/icons', 'backend/public',
    'frontend/dist/index.html', 'frontend/dist/assets', 'frontend/dist/sw.js']) {
    cpSync(path.join(root, file), path.join(app, file), { recursive: true });
  }
}

async function fixture(t, overrides = {}, mount = '/app/data') {
  const [webPort, apiPort] = await ports();
  const app = mkdtempSync(path.join(tmpdir(), 'galleria-http-'));
  const data = path.join(app, 'data');
  const url = `http://127.0.0.1:${webPort}`;
  const apiUrl = `http://127.0.0.1:${apiPort}`;
  // Do not start network-backed updates or send installation metrics during tests.
  const env = { GALLERIA_DISABLE_BACKGROUND: '1', GALLERIA_INSTALL_ANALYTICS: 'false', ...overrides };
  let child;
  let container;
  let logs;
  t.after(async () => {
    try { await stop(); }
    finally { rmSync(app, { recursive: true, force: true }); }
  });
  mkdirSync(data);
  if (!image) copyRuntime(app);

  function docker(...args) {
    return execFileSync('docker', args, { encoding: 'utf8', timeout: 20000 }).trim();
  }

  async function stop() {
    if (container) {
      try { docker('stop', '--time', '5', container); }
      finally {
        docker('rm', '-f', container);
        container = undefined;
      }
    }
    if (child?.pid && child.exitCode === null && child.signalCode === null) {
      const exited = once(child, 'exit');
      const timer = setTimeout(() => child.kill('SIGKILL'), 5000);
      child.kill('SIGTERM');
      try { await exited; }
      finally { clearTimeout(timer); }
    }
    child = undefined;
  }

  async function start() {
    logs = '';
    if (image) {
      // Run as the invoking UID, so files remain readable across restarts without chown.
      const args = ['run', '-d', '--pull=never', '--user', `${process.getuid()}:${process.getgid()}`,
        '-p', `127.0.0.1:${webPort}:3000`, '-p', `127.0.0.1:${apiPort}:3001`,
        '-v', `${data}:${mount}`];
      for (const [key, value] of Object.entries(env)) args.push('-e', `${key}=${value}`);
      if (mount === '/data') args.push('-e', 'DATA_DIR=/data');
      container = docker(...args, image);
    } else {
      child = spawn(binary, ['serve'], {
        cwd: app,
        env: {
          PATH: process.env.PATH, HOME: app, TMPDIR: app, ...env,
          DATA_DIR: data, GALLERIA_ROOT: app, BIND_HOST: '127.0.0.1',
          PORT: String(webPort), BACKEND_PORT: String(apiPort),
        },
        stdio: ['ignore', 'pipe', 'pipe'],
      });
      await once(child, 'spawn');
      for (const stream of [child.stdout, child.stderr]) {
        stream.on('data', chunk => { logs = (logs + chunk).slice(-16000); });
      }
    }

    // A healthy UI alone is not sufficient for a legacy split-port deployment.
    const deadline = Date.now() + 30000;
    for (const base of [url, apiUrl]) {
      let health;
      while (Date.now() < deadline) {
        if (child && (child.exitCode !== null || child.signalCode !== null)) break;
        try {
          health = await request(base + '/api/health', { signal: AbortSignal.timeout(1500) });
          break;
        } catch {
          await pause(100);
        }
      }
      if (!health) {
        if (container) logs = docker('logs', '--tail=60', container);
        assert.fail(`Did not reach ${base}/api/health within startup window.\n${logs}`);
      }
      assert.equal(health.status, 200);
      assert.match(health.headers.get('content-type') || '', /^application\/json/);
      const body = await health.json();
      assert.equal(body.status, 'ok');
      assert.equal(body.runtime, 'rust');
      assert.equal(body.version, '1.3.0');
    }
  }

  await start();
  return { url, apiUrl, data, env, restart: async () => { await stop(); await start(); } };
}

async function json(url, endpoint, body, headers = {}, method = 'POST') {
  const response = await request(url + endpoint, {
    method, headers: { 'content-type': 'application/json', origin: url, ...headers },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await response.text();
  assert.match(response.headers.get('content-type') || '', /^application\/json/,
    `${method} ${endpoint} returned ${response.status}: ${text.slice(0, 300)}`);
  return { status: response.status, headers: response.headers, body: JSON.parse(text) };
}
const password = 'A-test-password-123!';
const setup = { siteName: 'Test Gallery', authMethod: 'password', adminName: 'Test Admin', adminUsername: 'photographer', adminPassword: password };
async function login(f, identifier = { username: 'photographer' }, base = f.url, headers = {}) {
  const result = await json(base, '/api/auth-extended/login', { ...identifier, password }, headers);
  assert.equal(result.status, 200, JSON.stringify(result.body));
  const session = result.headers.getSetCookie().find(cookie => /^connect\.sid=[^;]/.test(cookie));
  assert.ok(session, 'login must reach the browser with a session cookie');
  assert.doesNotMatch(session, /;\s*Domain=/i);
  assert.match(session, /;\s*HttpOnly\b/i);
  assert.match(session, /;\s*SameSite=Lax\b/i);
  if (headers['x-forwarded-proto'] === 'https') assert.match(session, /;\s*Secure\b/i);
  return session.split(';')[0];
}

test('fresh single-origin setup, upload, CSRF, login and restart on a custom web port', { timeout: 120000 }, async t => {
  const f = await fixture(t);
  const page = await request(f.url);
  assert.equal(page.status, 200);
  const html = await page.text();
  assert.ok(html.includes(`window.__RUNTIME_API_URL__ = "${f.url}"`));
  const nonce = html.match(/<script nonce="([^"]+)">window\.__RUNTIME_API_URL__/)?.[1];
  assert.ok(nonce && page.headers.get('content-security-policy')?.includes(`'nonce-${nonce}'`));
  const entry = html.match(/<script [^>]*src="(\/assets\/[^"]+\.js)"/)?.[1];
  assert.ok(entry, 'Vite entry script must be present in rendered pages');
  const script = await request(f.url + entry);
  assert.equal(script.status, 200);
  assert.match(script.headers.get('content-type') || '', /javascript/);
  assert.ok((await script.arrayBuffer()).byteLength > 0);
  const setupStatus = async () => (await (await request(`${f.url}/api/setup/status`)).json()).setupComplete;
  assert.equal(await setupStatus(), false);
  assert.equal((await json(f.url, '/api/setup/initialize', { ...setup, adminUsername: 'bad@username' })).status, 400);
  assert.equal((await json(f.url, '/api/setup/initialize', { ...setup, authMethod: 'unknown' })).status, 400);
  assert.equal((await json(f.url, '/api/setup/initialize', { ...setup, authMethod: 'google', googleClientId: 'test', googleClientSecret: 'test' })).status, 400);
  // The wizard uploads a multipart avatar before creating the first administrator.
  const avatar = new FormData(); avatar.append('avatar', new Blob([png], { type: 'image/png' }), 'avatar.png');
  const upload = await request(`${f.url}/api/setup/upload-avatar`, { method: 'POST', headers: { origin: f.url }, body: avatar });
  assert.equal(upload.status, 200, await upload.text());
  const attempts = await Promise.all([
    json(f.url, '/api/setup/initialize', setup),
    json(f.url, '/api/setup/initialize', setup),
  ]);
  assert.deepEqual(attempts.map(result => result.status).sort(), [200, 409]);
  assert.equal(await setupStatus(), true);
  assert.equal((await json(f.url, '/api/setup/initialize', setup)).status, 409);
  const config = JSON.parse(readFileSync(path.join(f.data, 'config.json')));
  assert.equal(config.environment.frontend.apiUrl, '');
  assert.equal(config.environment.frontend.siteUrl, f.url);
  assert.deepEqual(config.environment.auth.authorizedEmails, []);
  const manifest = await request(f.url + '/manifest.json');
  assert.equal((await manifest.json()).name, setup.siteName);
  assert.ok(!(await (await request(f.url)).text()).includes(config.environment.auth.sessionSecret));
  let cookie = await login(f);
  const status = await request(`${f.url}/api/auth/status`, { headers: { cookie } });
  assert.equal((await status.json()).authenticated, true);
  const created = await json(f.url, '/api/albums', { name: 'proxy-test' }, { cookie });
  assert.equal(created.status, 200, JSON.stringify(created.body));
  const rejected = await json(f.url, '/api/albums', { name: 'evil' }, { cookie, origin: 'https://evil.example.com' });
  assert.equal(rejected.status, 403);
  const photo = new FormData(); photo.append('photo', new Blob([png], { type: 'image/png' }), 'photo.png');
  const photoUpload = await request(`${f.url}/api/albums/proxy-test/upload`, { method: 'POST', headers: { cookie, origin: f.url }, body: photo });
  const payload = await photoUpload.text();
  assert.equal(photoUpload.status, 200, payload);
  const uploaded = JSON.parse(payload);
  assert.equal(uploaded.success, true);
  assert.deepEqual(readFileSync(path.join(f.data, 'photos', 'proxy-test', uploaded.filename)), png);
  let asset;
  for (let i = 0; i < 40; i++) {
    asset = await request(`${f.url}/optimized/thumbnail/proxy-test/${uploaded.filename}`, { headers: { cookie } });
    if (asset.ok) break;
    await asset.body?.cancel();
    await pause(250);
  }
  assert.equal(asset.status, 200);
  assert.ok((await asset.arrayBuffer()).byteLength > 0);
  await f.restart();
  const retained = await request(`${f.url}/api/auth/status`, { headers: { cookie } });
  assert.equal((await retained.json()).authenticated, true, 'session survives first setup restart');
  assert.equal((await json(f.url, '/api/auth/logout', {}, { cookie })).status, 200);
  const loggedOut = await request(`${f.url}/api/auth/status`, { headers: { cookie } });
  assert.equal((await loggedOut.json()).authenticated, false, 'logout invalidates the stored session');
  cookie = await login(f);
  assert.equal((await request(`${f.url}/api/auth/status`, { headers: { cookie } })).status, 200);
  assert.ok(existsSync(path.join(f.data, 'gallery.db')));
});

test('private media respects sharing, unpublishing and deletion after successful reads', { timeout: 120000 }, async t => {
  const f = await fixture(t);
  assert.equal((await json(f.url, '/api/setup/initialize', setup)).status, 200);
  const headers = { cookie: await login(f) };
  const album = 'Private';
  const mutate = async (endpoint, body, method = 'POST') => {
    const result = await json(f.url, endpoint, body, headers, method);
    assert.equal(result.status, 200, JSON.stringify(result.body));
    return result.body;
  };
  await mutate('/api/albums', { name: album });
  // Seed completed video processing without requiring a codec or an external video.
  const db = new DatabaseSync(path.join(f.data, 'gallery.db'));
  try {
    const insert = db.prepare('INSERT INTO image_metadata (album, filename, media_type) VALUES (?, ?, ?)');
    insert.run(album, 'Photo.jpg', 'photo');
    insert.run(album, 'Film.mp4', 'video');
    insert.run(album, 'Other.mp4', 'video');
  } finally {
    db.close();
  }
  writeFileSync(path.join(f.data, 'photos', album, 'Photo.jpg'), jpg);
  for (const size of ['thumbnail', 'modal', 'download']) {
    const dir = path.join(f.data, 'optimized', size, album);
    mkdirSync(dir, { recursive: true });
    writeFileSync(path.join(dir, 'Photo.jpg'), jpg);
    if (size !== 'download') writeFileSync(path.join(dir, 'Film.jpg'), jpg);
  }
  for (const name of ['Film.mp4', 'Other.mp4']) {
    const dir = path.join(f.data, 'video', album, name);
    mkdirSync(path.join(dir, '360p'), { recursive: true });
    writeFileSync(path.join(dir, 'master.m3u8'), '#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=800000\n360p/playlist.m3u8\n');
    writeFileSync(path.join(dir, '360p/playlist.m3u8'), '#EXTM3U\n#EXTINF:4,\nsegment000.ts\n#EXT-X-ENDLIST\n');
    writeFileSync(path.join(dir, '360p/segment000.ts'), Buffer.from([1, 2, 3, 4, 5]));
  }

  async function read(endpoint, status, options = {}) {
    const res = await request(f.url + endpoint, options);
    const body = Buffer.from(await res.arrayBuffer());
    assert.equal(res.status, status, endpoint.split('?')[0]);
    if (status === 200 && endpoint.startsWith('/optimized/')) assert.deepEqual(body, jpg);
    return { cache: res.headers.get('cache-control') || '', body };
  }
  const thumbnail = `/optimized/thumbnail/${album}/Photo.jpg`;
  const modal = `/optimized/modal/${album}/Photo.jpg`;
  const download = `/optimized/download/${album}/Photo.jpg`;
  for (const path of [thumbnail, modal, download]) {
    assert.match((await read(path, 200, { headers })).cache, /no-store/i);
    await read(path, 403);
  }

  const { shareLink } = await mutate('/api/share-links/create', { album });
  const shared = `${thumbnail}?key=${shareLink.secretKey}`;
  assert.match((await read(shared, 200)).cache, /no-store/i);
  await mutate(`/api/share-links/${shareLink.id}`, undefined, 'DELETE');
  await read(shared, 403);

  const { shareLink: video } = await mutate('/api/share-links/create', { album, videoFilename: 'Film.mp4' });
  const sharedVideo = await read(`/api/shared/${video.secretKey}`, 200);
  assert.match(sharedVideo.cache, /no-store/i);
  assert.deepEqual(JSON.parse(sharedVideo.body).photos.map(photo => photo.id), [`${album}/Film.mp4`]);
  const key = `?key=${video.secretKey}`;
  const playlist = `/api/video/${album}/Film.mp4/master.m3u8${key}`;
  const master = await read(playlist, 200);
  assert.ok(master.body.toString().includes('360p/playlist.m3u8' + key));
  assert.match(master.cache, /no-store/i);
  const variant = `/api/video/${album}/Film.mp4/360p/`;
  const track = await read(variant + 'playlist.m3u8' + key, 200);
  assert.ok(track.body.toString().includes('segment000.ts' + key));
  const segment = variant + 'segment000.ts' + key;
  const range = await read(segment, 206, { headers: { range: 'bytes=1-3' } });
  assert.deepEqual(range.body, Buffer.from([2, 3, 4]));
  assert.match(range.cache, /no-store/i);
  await read(`/api/video/${album}/Other.mp4/master.m3u8${key}`, 403);
  for (const size of ['thumbnail', 'modal']) {
    assert.match((await read(`/optimized/${size}/${album}/Film.jpg${key}`, 200)).cache, /no-store/i);
  }
  for (const path of [thumbnail, modal, download]) await read(path + key, 403);
  await mutate(`/api/share-links/${video.id}`, undefined, 'DELETE');
  await read(playlist, 403);
  await read(segment, 403);
  await read(`/optimized/thumbnail/${album}/Film.jpg${key}`, 403);

  const visibility = published => mutate(`/api/albums/${album}/visibility`, {
    published, showOnHomepage: false, downloadsEnabled: false,
  }, 'PATCH');
  const albumData = `/api/albums/${album}/photos-json`;
  await visibility(true);
  await read(albumData, 200);
  for (const path of [thumbnail, modal]) {
    assert.doesNotMatch((await read(path, 200)).cache, /immutable/i);
  }
  await read(download, 403);
  await visibility(false);
  await read(albumData, 403);
  await read(`/albums-data/${album}.json`, 404);
  for (const path of [thumbnail, modal]) {
    await read(path, 403);
    await read(path, 200, { headers });
  }
  await mutate(`/api/albums/${album}/photos/Photo.jpg`, undefined, 'DELETE');
  for (const path of [thumbnail, modal, download]) await read(path, 404, { headers });
});

for (const domain of ['', 'https://photos.example.com']) {
  test(`HTTPS proxy with DOMAIN=${domain || '(blank)'} preserves URLs, secure cookies and Google callback`, { timeout: 120000 }, async t => {
    const f = await fixture(t, { DOMAIN: domain }, '/data');
    const headers = { 'x-forwarded-host': 'photos.example.com', 'x-forwarded-proto': 'https', origin: 'https://photos.example.com' };
    const crossOrigin = await json(f.url, '/api/setup/initialize', setup, { ...headers, origin: 'https://other.example.com' });
    assert.equal(crossOrigin.status, 403);
    assert.equal(existsSync(path.join(f.data, 'config.json')), false);
    const page = await request(f.url, { headers });
    assert.equal(page.status, 200);
    assert.match(await page.text(), /window.__RUNTIME_API_URL__ = "https:\/\/photos.example.com"/);
    const result = await json(f.url, '/api/setup/initialize', setup, headers);
    assert.equal(result.status, 200, JSON.stringify(result.body));
    await login(f, undefined, f.url, headers);
    const configPath = path.join(f.data, 'config.json');
    const config = JSON.parse(readFileSync(configPath));
    config.environment.auth.google = { enabled: true, clientId: 'test-client', clientSecret: 'test-secret' };
    writeFileSync(configPath, JSON.stringify(config));
    await f.restart();
    const oauth = await request(`${f.url}/api/auth/google`, { headers });
    assert.equal(oauth.status, 302);
    assert.equal(new URL(oauth.headers.get('location')).searchParams.get('redirect_uri'), 'https://photos.example.com/api/auth/google/callback');
  });
}

test('legacy email accounts, persisted API config and split-domain environment survive upgrades', { timeout: 120000 }, async t => {
  const f = await fixture(t, { FRONTEND_DOMAIN: 'https://photos.example.com', BACKEND_DOMAIN: 'https://api.example.com' });
  const legacySetup = { ...setup, adminUsername: undefined, authorizedEmail: 'existing@example.com' };
  assert.equal((await json(f.url, '/api/setup/initialize', legacySetup)).status, 200);
  function admin() {
    const db = new DatabaseSync(path.join(f.data, 'gallery.db'), { readOnly: true });
    try { return db.prepare('SELECT id, email, password_hash, role FROM users').get(); }
    finally { db.close(); }
  }
  const before = admin();
  const configPath = path.join(f.data, 'config.json');
  const config = JSON.parse(readFileSync(configPath));
  delete config.environment.frontend.siteUrl; // Pre-1.2.0 config shape.
  writeFileSync(configPath, JSON.stringify(config));
  await f.restart();
  const headers = { 'x-forwarded-host': 'photos.example.com', 'x-forwarded-proto': 'https' };
  const page = await request(f.url, { headers });
  assert.equal(page.status, 200);
  assert.match(await page.text(), /window.__RUNTIME_API_URL__ = "https:\/\/api.example.com"/);
  async function checkBrowserLogin() {
    const proxy = { 'x-forwarded-host': 'api.example.com', 'x-forwarded-proto': 'https', origin: 'https://photos.example.com' };
    const preflight = await request(f.apiUrl + '/api/auth-extended/login', {
      method: 'OPTIONS',
      headers: { ...proxy, 'access-control-request-method': 'POST', 'access-control-request-headers': 'content-type' },
    });
    assert.equal(preflight.status, 204);
    assert.equal(preflight.headers.get('access-control-allow-origin'), proxy.origin);
    assert.equal(preflight.headers.get('access-control-allow-credentials'), 'true');
    assert.match(preflight.headers.get('access-control-allow-methods') || '', /POST/);
    assert.match(preflight.headers.get('access-control-allow-headers') || '', /content-type/i);
    await login(f, { email: 'existing@example.com' }, f.apiUrl, proxy);
  }
  await checkBrowserLogin();
  // Persisted config alone must also keep an existing split deployment working.
  f.env.FRONTEND_DOMAIN = ''; f.env.BACKEND_DOMAIN = '';
  await f.restart();
  const savedPage = await request(f.url, { headers });
  assert.match(await savedPage.text(), /window.__RUNTIME_API_URL__ = "https:\/\/api.example.com"/);
  await checkBrowserLogin();
  assert.deepEqual(admin(), before);
});
