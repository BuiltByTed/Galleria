import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import express from 'express';
import session from 'express-session';
import passport from 'passport';
import speakeasy from 'speakeasy';

// Exercise the mounted routes against an isolated local database and session store.
const dir = mkdtempSync(join(tmpdir(), 'galleria-auth-'));
process.env.DATA_DIR = dir;
process.env.DOMAIN = 'https://gallery.example.test';
const database = await import('../database.js');
const users = await import('../database-users.js');
const { getCurrentConfig } = await import('../config.js');
const authRouter = (await import('../routes/auth.js')).default;
const extendedRouter = (await import('../routes/auth-extended.js')).default;
const db = database.initializeDatabase();

const app = express();
app.use(express.json(), session({
  secret: 'local-test-session-secret',
  saveUninitialized: false,
  resave: false,
}), passport.initialize(), passport.session());
app.use('/auth', authRouter);
app.use('/extended', extendedRouter);
const server = app.listen(0, '127.0.0.1');
await once(server, 'listening');
const address = server.address();
assert.ok(address && typeof address !== 'string');
const base = `http://127.0.0.1:${address.port}`;

test.after(() => {
  server.close();
  server.closeAllConnections();
  db.close();
  rmSync(dir, { recursive: true, force: true });
});

function request(path: string, cookie = '', data?: unknown) {
  return fetch(base + path, {
    method: data === undefined ? 'GET' : 'POST',
    headers: { Cookie: cookie, 'Content-Type': 'application/json' },
    redirect: 'manual',
    body: JSON.stringify(data),
  });
}

const password = 'a local test password';
async function login(email: string) {
  const result = await request('/extended/login', '', { email, password });
  assert.equal(result.status, 200);
  const cookie = result.headers.get('set-cookie')?.split(';')[0];
  assert.ok(cookie);
  return cookie;
}

test('status and authorization reflect live role and active state', async () => {
  const user = users.createUser({ email: 'owner@example.test', role: 'admin', password });
  const cookie = await login(user.email);
  const before = await request('/auth/status', cookie);
  assert.match(before.headers.get('cache-control') ?? '', /no-store/);
  const { user: profile } = await before.json();
  assert.equal(profile.role, 'admin');
  assert.ok(!('password_hash' in profile));
  assert.ok(users.getUserById(user.id)?.last_login_at);

  users.updateUser(user.id, { role: 'viewer' });
  assert.equal((await (await request('/auth/status', cookie)).json()).user.role, 'viewer');
  assert.equal((await request('/extended/users', cookie)).status, 403);
  users.updateUser(user.id, { is_active: false });
  assert.equal((await (await request('/auth/status', cookie)).json()).authenticated, false);
  assert.equal((await request('/extended/user/methods', cookie)).status, 401);
});

test('Google sign-in respects settings and issues state without contacting a provider', async () => {
  const config = getCurrentConfig().auth.google;
  assert.equal((await request('/auth/google')).status, 404);
  const initial = { ...config };
  try {
    Object.assign(config, { enabled: true, clientId: 'example', clientSecret: 'example' });
    const response = await request('/auth/google');
    assert.equal(response.status, 302);
    const redirect = new URL(response.headers.get('location')!);
    assert.ok(redirect.searchParams.get('state'));
    assert.ok(response.headers.get('set-cookie'));
  } finally {
    Object.assign(config, initial);
  }
});

test('MFA setup is session-bound, uses server codes, and cannot be reset through the admin self route', async () => {
  const user = users.createUser({ email: 'admin@example.test', role: 'admin', password });
  const cookie = await login(user.email);
  const otherSession = await login(user.email);
  const setup = await (await request('/extended/mfa/setup', cookie, {})).json();
  const verification = {
    setupToken: setup.setupToken,
    token: speakeasy.totp({ secret: setup.secret, encoding: 'base32' }),
  };
  assert.equal((await request('/extended/mfa/verify-setup', otherSession, verification)).status, 400);
  assert.equal((await request('/extended/mfa/verify-setup', cookie, verification)).status, 200);
  assert.equal(users.getUserById(user.id)?.backup_codes?.length, setup.backupCodes.length);
  assert.equal((await request(`/extended/users/${user.id}/reset-mfa`, cookie, {})).status, 403);
  const loginBody = { email: user.email, password, mfaToken: setup.backupCodes[0] };
  assert.equal((await request('/extended/login', '', loginBody)).status, 200);
  assert.equal(users.getUserById(user.id)?.backup_codes?.length, setup.backupCodes.length - 1);
});

test('reset links are single-use, reject oversized passwords and revoke other logins', async () => {
  const email = 'reset@example.test';
  const user = users.createUser({ email, password, auth_methods: ['credentials'] });
  const cookie = await login(email);
  const token = 'a'.repeat(64);
  assert.ok(users.setPasswordResetToken(user.id, token, new Date(Date.now() + 60_000).toISOString()));
  const path = `/extended/password-reset/${token}/complete`;
  assert.equal((await request(path, '', { password: 'é'.repeat(37) })).status, 400);
  assert.equal((await request(path, '', { password: 'a new password' })).status, 200);
  assert.equal((await request(path, '', { password: 'another password' })).status, 404);
  const status = await request('/auth/status', cookie);
  assert.equal((await status.json()).authenticated, false);
});
