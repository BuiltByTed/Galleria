// Real HTTP regression tests using isolated storage. Set GALLERIA_TEST_IMAGE to
// test the combined Docker image, including the original Unraid volume mount.
import assert from 'node:assert/strict';
import test from 'node:test';
import { spawn, execFileSync } from 'node:child_process';
import { cpSync, mkdtempSync, writeFileSync, readFileSync, mkdirSync, rmSync, existsSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import net from 'node:net';
import { fileURLToPath } from 'node:url';
import Database from 'better-sqlite3';
import sharp from 'sharp';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const image = process.env.GALLERIA_TEST_IMAGE;
const pause = ms => new Promise(resolve => setTimeout(resolve, ms));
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

// The backend writes and prunes frontend/dist/albums-data outside DATA_DIR.
// Run the HTTP services from a temporary copy so neither that directory nor
// the developer's .env, generated homepage or gallery can affect the tests.
function copyRuntime(app) {
  for (const file of [
    'package.json', 'config/config.defaults.json', 'config/icons', 'shared', 'scripts',
    'backend/package.json', 'backend/tsconfig.json', 'backend/src', 'backend/public',
    'frontend/package.json', 'frontend/server.js', 'frontend/proxy.js', 'frontend/logger.js',
  ]) {
    cpSync(path.join(root, file), path.join(app, file), { recursive: true });
  }
  for (const dir of ['', 'backend', 'frontend']) {
    const modules = path.join(root, dir, 'node_modules');
    if (existsSync(modules)) symlinkSync(modules, path.join(app, dir, 'node_modules'), 'junction');
  }
  // Exercise the built HTML if available, but don't require a Vite build to test HTTP routes.
  const built = path.join(root, 'frontend/dist/index.html');
  cpSync(existsSync(built) ? built : path.join(root, 'frontend/index.html'), path.join(app, 'frontend/dist/index.html'));
}
async function fixture(t, overrides = {}, mount = '/app/data') {
  const [webPort, apiPort] = await ports();
  const app = mkdtempSync(path.join(tmpdir(), 'galleria-deployment-'));
  const data = path.join(app, 'data');
  t.after(async () => {
    try { await stop(); }
    finally { rmSync(app, { recursive: true, force: true }); }
  });
  let children = [];
  let container;
  let logs = '';
  mkdirSync(data);
  for (const dir of ['photos', 'optimized', 'logs']) mkdirSync(path.join(data, dir));
  // Suppress unrelated external download/analytics traffic in test fixtures.
  writeFileSync(path.join(data, 'GeoLite2-City.mmdb'), 'test');
  writeFileSync(path.join(data, '.installation-analytics.json'), JSON.stringify({ installation_started: true, setup_complete: true }));
  const url = `http://127.0.0.1:${webPort}`;
  const env = { DOMAIN: '', FRONTEND_DOMAIN: '', BACKEND_DOMAIN: '', API_URL: '', ALLOWED_ORIGINS: '', LOG_LEVEL: 'error', GALLERIA_INSTALL_ANALYTICS: 'false', ...overrides };
  const ownData = () => {
    if (container) execFileSync('docker', ['exec', container, 'chown', '-R', `${process.getuid()}:${process.getgid()}`, mount], { stdio: 'ignore' });
  };
  async function stop() {
    if (container) {
      try { ownData(); }
      finally {
        execFileSync('docker', ['rm', '-f', container], { stdio: 'ignore' });
        container = undefined;
      }
    }
    await Promise.all(children.map(child => new Promise(resolve => {
      if (child.exitCode !== null || child.signalCode !== null) return resolve();
      const timer = setTimeout(() => child.kill('SIGKILL'), 5000);
      child.once('exit', () => { clearTimeout(timer); resolve(); });
      child.kill('SIGTERM');
    })));
    children = [];
  }
  const start = async () => {
    if (image) {
      const args = ['run', '-d', '--name', `galleria-test-${webPort}`, '-p', `127.0.0.1:${webPort}:3000`, '-p', `127.0.0.1:${apiPort}:3001`, '-v', `${data}:${mount}`];
      for (const [key, value] of Object.entries(env)) args.push('-e', `${key}=${value}`);
      if (mount === '/data') args.push('-e', 'DATA_DIR=/data');
      container = execFileSync('docker', [...args, image], { encoding: 'utf8' }).trim();
    } else {
      for (const [cwd, args, servicePort] of [
        ['backend', ['--import', 'tsx', 'src/server.ts'], apiPort],
        ['frontend', ['server.js'], webPort],
      ]) {
        const child = spawn(process.execPath, args, {
          cwd: path.join(app, cwd),
          env: {
            PATH: process.env.PATH, TMPDIR: app, NODE_ENV: 'test', ...env, DATA_DIR: data,
            PORT: String(servicePort), HOST: '127.0.0.1',
            BACKEND_INTERNAL_URL: `http://127.0.0.1:${apiPort}`,
          },
          stdio: ['ignore', 'pipe', 'pipe'],
        });
        for (const stream of [child.stdout, child.stderr]) stream.on('data', chunk => { logs = (logs + chunk).slice(-16000); });
        children.push(child);
      }
    }
    for (let i = 0; i < 160; i++) {
      if (children.some(child => child.exitCode !== null || child.signalCode !== null)) break;
      try {
        const response = await request(`${url}/api/health`, { signal: AbortSignal.timeout(1500) });
        if (response.ok && (await response.json()).status === 'ok') return;
        await response.body?.cancel();
      } catch {}
      await pause(250);
    }
    if (container) logs = execFileSync('docker', ['logs', container], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
    throw new Error(`Services did not become ready:\n${logs}`);
  };
  if (!image) copyRuntime(app);
  await start();
  return { ownData, url, apiUrl: `http://127.0.0.1:${apiPort}`, data, env, restart: async () => { await stop(); await start(); } };
}
async function json(url, endpoint, body, headers = {}, method = 'POST') {
  const response = await request(url + endpoint, { method, headers: { 'content-type': 'application/json', origin: url, ...headers }, body: body === undefined ? undefined : JSON.stringify(body) });
  return { status: response.status, headers: response.headers, body: await response.json() };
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
  assert.match(await (await request(f.url)).text(), new RegExp(`window.__RUNTIME_API_URL__ = "${f.url}"`));
  assert.equal((await json(f.url, '/api/setup/initialize', { ...setup, adminUsername: 'bad@username' })).status, 400);
  assert.equal((await json(f.url, '/api/setup/initialize', { ...setup, authMethod: 'unknown' })).status, 400);
  assert.equal((await json(f.url, '/api/setup/initialize', { ...setup, authMethod: 'google', googleClientId: 'test', googleClientSecret: 'test' })).status, 400);
  // Multipart avatar upload must reach the backend intact during OOBE.
  const png = await sharp({ create: { width: 32, height: 32, channels: 3, background: '#3388aa' } }).png().toBuffer();
  const avatar = new FormData(); avatar.append('avatar', new Blob([png], { type: 'image/png' }), 'avatar.png');
  const upload = await request(`${f.url}/api/setup/upload-avatar`, { method: 'POST', headers: { origin: f.url }, body: avatar });
  assert.equal(upload.status, 200, await upload.text());
  const attempts = await Promise.all([
    json(f.url, '/api/setup/initialize', setup),
    json(f.url, '/api/setup/initialize', setup),
  ]);
  assert.deepEqual(attempts.map(result => result.status).sort(), [200, 409]);
  assert.equal((await json(f.url, '/api/setup/initialize', setup)).status, 409);
  f.ownData();
  const config = JSON.parse(readFileSync(path.join(f.data, 'config.json')));
  assert.equal(config.environment.frontend.apiUrl, '');
  assert.equal(config.environment.frontend.siteUrl, f.url);
  assert.deepEqual(config.environment.auth.authorizedEmails, []);
  let cookie = await login(f);
  const status = await request(`${f.url}/api/auth/status`, { headers: { cookie } });
  assert.equal((await status.json()).authenticated, true);
  const created = await json(f.url, '/api/albums', { name: 'proxy-test' }, { cookie });
  assert.equal(created.status, 200, JSON.stringify(created.body));
  const rejected = await json(f.url, '/api/albums', { name: 'evil' }, { cookie, origin: 'https://evil.example.com' });
  assert.equal(rejected.status, 403);
  const photo = new FormData(); photo.append('photo', new Blob([png], { type: 'image/png' }), 'photo.png');
  const photoUpload = await request(`${f.url}/api/albums/proxy-test/upload`, { method: 'POST', headers: { cookie, origin: f.url }, body: photo });
  assert.equal(photoUpload.status, 200, await photoUpload.clone().text());
  const uploaded = await photoUpload.json();
  assert.equal(uploaded.success, true);
  f.ownData();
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
  // Backend remains directly reachable for old reverse proxy mappings.
  assert.equal((await request(`${f.apiUrl}/api/health`)).status, 200);
  await f.restart();
  const retained = await request(`${f.url}/api/auth/status`, { headers: { cookie } });
  assert.equal((await retained.json()).authenticated, true, 'session survives first OOBE restart');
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
  f.ownData();
  const db = new Database(path.join(f.data, 'gallery.db'), { fileMustExist: true });
  try {
    const insert = db.prepare('INSERT INTO image_metadata (album, filename, media_type) VALUES (?, ?, ?)');
    insert.run(album, 'Photo.jpg', 'photo');
    insert.run(album, 'Film.mp4', 'video');
    insert.run(album, 'Other.mp4', 'video');
  } finally {
    db.close();
  }
  const jpg = await sharp({ create: { width: 8, height: 8, channels: 3, background: '#115566' } }).jpeg().toBuffer();
  writeFileSync(path.join(f.data, 'photos', album, 'Photo.jpg'), jpg);
  for (const size of ['thumbnail', 'modal', 'download']) {
    const dir = path.join(f.data, 'optimized', size, album);
    mkdirSync(dir, { recursive: true });
    writeFileSync(path.join(dir, 'Photo.jpg'), jpg);
    if (size !== 'download') writeFileSync(path.join(dir, 'Film.jpg'), jpg);
  }
  for (const name of ['Film.mp4', 'Other.mp4']) {
    const dir = path.join(f.data, 'video', album, name);
    mkdirSync(dir, { recursive: true });
    writeFileSync(path.join(dir, 'master.m3u8'), '#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=800000\n360p/playlist.m3u8\n');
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
  await read(`/api/video/${album}/Other.mp4/master.m3u8${key}`, 403);
  for (const size of ['thumbnail', 'modal']) {
    assert.match((await read(`/optimized/${size}/${album}/Film.jpg${key}`, 200)).cache, /no-store/i);
  }
  for (const path of [thumbnail, modal, download]) await read(path + key, 403);
  await mutate(`/api/share-links/${video.id}`, undefined, 'DELETE');
  await read(playlist, 403);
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
  f.ownData();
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
  f.ownData();
  const db = new Database(path.join(f.data, 'gallery.db'));
  const before = db.prepare('SELECT id, email, password_hash, role FROM users').get();
  db.close();
  f.ownData();
  const configPath = path.join(f.data, 'config.json');
  const config = JSON.parse(readFileSync(configPath));
  delete config.environment.frontend.siteUrl; // Pre-1.2.0 config shape.
  writeFileSync(configPath, JSON.stringify(config));
  await f.restart();
  const headers = { 'x-forwarded-host': 'photos.example.com', 'x-forwarded-proto': 'https' };
  const page = await request(f.url, { headers });
  assert.equal(page.status, 200);
  assert.match(await page.text(), /window.__RUNTIME_API_URL__ = "https:\/\/api.example.com"/);
  await login(f, { email: 'existing@example.com' }, f.apiUrl, { 'x-forwarded-host': 'api.example.com', 'x-forwarded-proto': 'https', origin: 'https://photos.example.com' });
  // Persisted config alone must also keep an existing split deployment working.
  f.env.FRONTEND_DOMAIN = ''; f.env.BACKEND_DOMAIN = '';
  await f.restart();
  const savedPage = await request(f.url, { headers });
  assert.match(await savedPage.text(), /window.__RUNTIME_API_URL__ = "https:\/\/api.example.com"/);
  await login(f, { email: 'existing@example.com' }, f.apiUrl, { 'x-forwarded-host': 'api.example.com', 'x-forwarded-proto': 'https', origin: 'https://photos.example.com' });
  f.ownData();
  const upgradedDb = new Database(path.join(f.data, 'gallery.db'));
  assert.deepEqual(upgradedDb.prepare('SELECT id, email, password_hash, role FROM users').get(), before);
  upgradedDb.close();
});
