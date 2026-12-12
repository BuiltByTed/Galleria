import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import express, { type Request, type Response } from 'express';

const dataDir = mkdtempSync(path.join(tmpdir(), 'galleria-config-'));
const relativeDataPath = path.relative(fileURLToPath(new URL('../../', import.meta.url)), dataDir);
Object.assign(process.env, {
  DATA_DIR: relativeDataPath, DOMAIN: '', API_URL: '', FRONTEND_DOMAIN: '',
  BACKEND_DOMAIN: '', ALLOWED_ORIGINS: '', SESSION_SECRET: '',
});
const { DATA_DIR, getAllowedOrigins, getConfigExists, isOriginAllowed, reloadConfig } = await import('./config.js');
const { checkRequestOrigin, getSessionSecret } = await import('./security.js');
test.after(() => rmSync(dataDir, { recursive: true, force: true }));

test('relative data directories resolve from the project root', () => {
  assert.equal(DATA_DIR, dataDir);
});

test('only explicitly configured origins receive credentials, including during setup', () => {
  assert.equal(getConfigExists(), false);
  for (const origin of [
    'http://localhost:3000', 'http://localhost:9999', 'http://127.0.0.1:5173', 'http://192.168.1.50:3000',
    'http://10.0.0.2:3001', 'https://203.0.113.14:3000', 'http://attacker.example.com',
    'https://evil.example', 'http://evil.example:3000', 'null', '', 'not-a-url', undefined, null,
  ]) assert.equal(isOriginAllowed(origin), false, String(origin));

  process.env.FRONTEND_DOMAIN = 'photos.example.com/';
  process.env.BACKEND_DOMAIN = 'https://api.example.com';
  process.env.ALLOWED_ORIGINS = 'http://192.168.1.50:8765, https://others.example:443, invalid url';
  assert.deepEqual(getAllowedOrigins(), [
    'https://photos.example.com', 'https://api.example.com',
    'http://192.168.1.50:8765', 'https://others.example',
  ]);
  for (const origin of getAllowedOrigins()) assert.ok(isOriginAllowed(origin));
  assert.equal(isOriginAllowed('https://photos.example.com.attacker.example'), false);
  assert.equal(isOriginAllowed('https://photos.example.com/path'), false);
  assert.equal(isOriginAllowed('https://user@photos.example.com'), false);
  assert.equal(isOriginAllowed('https://photos.example.com:9443'), false);
  process.env.FRONTEND_DOMAIN = process.env.BACKEND_DOMAIN = process.env.ALLOWED_ORIGINS = '';
});

const app = express();
app.set('trust proxy', 'loopback');
function writeAllowed(headers: Record<string, string>, remoteAddress = '127.0.0.1') {
  const req = {
    method: 'POST',
    app,
    socket: { remoteAddress },
    headers: { host: 'gallery.local:8765', ...headers },
    get: (name: string) => headers[name.toLowerCase()],
  } as Request;
  let allowed = false;
  const res = {
    status(code: number) { assert.equal(code, 403); return this; },
    json() {},
  } as Response;
  checkRequestOrigin(req, res, () => { allowed = true; });
  return allowed;
}

test('browser writes accept the exact WebUI origin on custom ports and reject third parties', () => {
  assert.ok(writeAllowed({ origin: 'http://gallery.local:8765' }));
  assert.ok(writeAllowed({ referer: 'http://gallery.local:8765/admin' }));
  const forwarded = { 'x-forwarded-host': 'photos.example', 'x-forwarded-proto': 'https', origin: 'https://photos.example' };
  assert.ok(writeAllowed(forwarded));
  assert.equal(writeAllowed(forwarded, '203.0.113.8'), false);
  assert.ok(writeAllowed({})); // CLI
  assert.equal(writeAllowed({ origin: 'https://unrelated.example' }), false);
  assert.equal(writeAllowed({ origin: 'http://gallery.local:3000' }), false);
  assert.equal(writeAllowed({ origin: 'null', referer: 'http://gallery.local:8765' }), false);
  assert.equal(writeAllowed({ referer: 'bad' }), false);
  assert.equal(writeAllowed({ origin: 'http://gallery.local:8765/admin' }), false);
  assert.equal(writeAllowed({ 'sec-fetch-site': 'cross-site' }), false);
});

test('session signing rejects known sample values and honors the environment', () => {
  for (const secret of [' ', 'your-session-secret-here', 'CHANGE_ME_IN_PRODUCTION_OR_SETUP_WILL_GENERATE_ONE', '********']) {
    process.env.SESSION_SECRET = secret;
    assert.throws(getSessionSecret);
  }
  process.env.SESSION_SECRET = 'test-environment-session-secret';
  assert.equal(getSessionSecret(), 'test-environment-session-secret');
  process.env.SESSION_SECRET = '';
});

test('an interrupted config update retains the previous settings and signing key', async () => {
  const file = path.join(dataDir, 'config.json');
  writeFileSync(file, JSON.stringify({
    environment: {
      frontend: { siteUrl: 'https://gallery.example' },
      backend: { allowedOrigins: ['https://app.example'] },
      security: {},
      auth: { sessionSecret: 'test-installed-session-secret' },
    },
  }));
  assert.equal(reloadConfig().success, true);
  assert.equal((await import('./config.js')).default.frontend.siteUrl, 'https://gallery.example');
  assert.ok(isOriginAllowed('https://app.example'));
  writeFileSync(file, '{');
  assert.deepEqual(reloadConfig(), { success: false, configExists: true });
  assert.equal(getSessionSecret(), 'test-installed-session-secret');
  assert.ok(isOriginAllowed('https://app.example'));
});
