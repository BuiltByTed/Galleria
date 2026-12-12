import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, beforeEach, test } from 'node:test';
import express from 'express';
import nodemailer from 'nodemailer';
import webPush from 'web-push';

const dir = mkdtempSync(join(tmpdir(), 'galleria-notifications-'));
const configPath = join(dir, 'config.json');
process.env.DATA_DIR = dir;
process.env.FRONTEND_DOMAIN = 'https://gallery.example';
const keys = webPush.generateVAPIDKeys();
const config = {
  environment: { frontend: {}, backend: {}, auth: {}, security: {} },
  branding: { siteName: 'A & B <studio>', avatarPath: '/photos/"test.png' },
  email: {
    enabled: true,
    from: { name: 'Galleria', address: 'mail@example.com' },
    smtp: { host: 'smtp.example.com', secure: false, port: 587, auth: { user: 'mail', pass: 'test' } }
  },
  notificationPreferences: { userInvited: false, albumCreated: 'bad-value', obsolete: true },
  pushNotifications: {
    enabled: true,
    vapidPublicKey: keys.publicKey,
    vapidPrivateKey: keys.privateKey,
    vapidSubject: 'mailto:admin@example.com',
  }
};
const readConfig = () => JSON.parse(readFileSync(configPath, 'utf8'));
writeFileSync(configPath, JSON.stringify(config));

const { reloadConfig } = await import('./config.js');
const { getDatabase, closeDatabase } = await import('./database.js');
const push = await import('./push-notifications.js');
const email = await import('./email.js');
const logger = await import('./utils/logger.js');
const { SECRET_MASK } = await import('./utils/config-secrets.js');
const db = getDatabase();
db.exec(`INSERT INTO users (id, email, role) VALUES (1, 'admin@example.com', 'admin'), (2, 'manager@example.com', 'manager')`);

const app = express();
app.use(express.json(), (req, _res, next) => {
  // Exercise the real role checks, with a local test session.
  req.session = { userId: Number(req.get('test-user')) } as any;
  next();
});
app.use('/push', (await import('./routes/push-notifications.js')).default);
app.use('/prefs', (await import('./routes/notification-preferences.js')).default);
const server = app.listen(0, '127.0.0.1');
await once(server, 'listening');
const base = `http://127.0.0.1:${(server.address() as import('node:net').AddressInfo).port}`;
function request(path: string, body?: unknown, userId = 1) {
  return fetch(base + path, {
    method: body === undefined ? 'GET' : path === '/prefs' ? 'PUT' : 'POST',
    headers: { 'Content-Type': 'application/json', 'test-user': String(userId), Origin: base },
    body: JSON.stringify(body)
  });
}

beforeEach(() => {
  writeFileSync(configPath, JSON.stringify(config));
  assert.equal(reloadConfig().success, true);
  db.exec('DELETE FROM push_subscriptions; UPDATE users SET is_active = 1');
});
after(() => {
  server.close();
  closeDatabase();
  rmSync(dir, { recursive: true, force: true });
});

const subscription = {
  endpoint: 'https://fcm.googleapis.com/fcm/send/test',
  keys: { p256dh: webPush.generateVAPIDKeys().publicKey, auth: randomBytes(16).toString('base64url') }
};

test('only an admin can rotate keys and the private key stays in DATA_DIR', async () => {
  push.saveSubscription(2, subscription, 'browser');
  assert.equal((await request('/push/generate-keys', {}, 2)).status, 403);
  assert.deepEqual(readConfig(), config);
  assert.equal(push.getUserSubscriptions(2).length, 1);
  const response = await request('/push/generate-keys', {});
  assert.equal(response.status, 200);
  const body = await response.json();
  const updated = readConfig().pushNotifications;
  assert.equal(body.publicKey, updated.vapidPublicKey);
  assert.equal(body.privateKey, SECRET_MASK);
  assert.notEqual(updated.vapidPrivateKey, keys.privateKey);
  assert.ok(!JSON.stringify(body).includes(updated.vapidPrivateKey));
  assert.equal(push.getUserSubscriptions(2).length, 0);
});

test('a stale settings page cannot rotate newly generated keys or erase subscriptions', async () => {
  const initial = readConfig();
  delete initial.pushNotifications;
  writeFileSync(configPath, JSON.stringify(initial));
  const first = await request('/push/generate-keys', { expectedPublicKey: '' });
  assert.equal(first.status, 200);
  const current = readConfig();
  assert.ok(push.saveSubscription(1, subscription, 'browser'));
  for (const expectedPublicKey of ['', keys.publicKey]) {
    assert.equal((await request('/push/generate-keys', { expectedPublicKey })).status, 409);
    assert.deepEqual(readConfig(), current);
    assert.deepEqual(push.getUserSubscriptions(1), [subscription]);
  }
  const expectedPublicKey = current.pushNotifications.vapidPublicKey;
  assert.equal((await request('/push/generate-keys', { expectedPublicKey })).status, 200);
  assert.notEqual(readConfig().pushNotifications.vapidPublicKey, expectedPublicKey);
});

test('reloading a mismatched key pair disables delivery without exposing secrets in logs', t => {
  const logs: string[] = [];
  const record = (...args: unknown[]) => logs.push(JSON.stringify(args));
  t.mock.method(console, 'log', record);
  t.mock.method(console, 'warn', record);
  t.mock.method(console, 'error', record);
  const level = logger.getLogLevel();
  t.after(() => logger.setLogLevel(level));
  logger.initLogger('trace');
  assert.ok(push.isPushNotificationsEnabled());
  const next = readConfig();
  next.pushNotifications.vapidPrivateKey = webPush.generateVAPIDKeys().privateKey;
  writeFileSync(configPath, JSON.stringify(next));
  assert.ok(reloadConfig().success);
  assert.equal(push.isPushNotificationsEnabled(), false);
  assert.ok(!logs.join('').includes(keys.privateKey));
  assert.ok(!logs.join('').includes(next.pushNotifications.vapidPrivateKey));
});

test('reject malformed push endpoints and key material before sending', async t => {
  const send = t.mock.method(webPush, 'sendNotification', async () => {});
  const invalid = { ...subscription, endpoint: 'https://example.org/push' };
  assert.equal((await request('/push/subscribe', { subscription: invalid })).status, 400);
  assert.equal(push.isValidSubscription({ ...subscription, keys: { ...subscription.keys, auth: 'bad' } }), false);
  assert.equal(push.isValidSubscription({ ...subscription, endpoint: 'http://fcm.googleapis.com/test' }), false);
  db.prepare(`INSERT INTO push_subscriptions (user_id, endpoint, p256dh, auth) VALUES (1, ?, ?, ?)`)
    .run(invalid.endpoint, subscription.keys.p256dh, subscription.keys.auth);
  assert.equal((await request('/push/test', {})).status, 409);
  assert.equal(send.mock.callCount(), 0);
});

test('only the owner may refresh device keys or remove a subscription', async () => {
  const updated = { ...subscription, keys: { ...subscription.keys, auth: randomBytes(16).toString('base64url') } };
  assert.equal((await request('/push/subscribe', { subscription })).status, 200);
  assert.equal((await request('/push/subscribe', { subscription: updated }, 2)).status, 409);
  assert.equal((await request('/push/unsubscribe', subscription, 2)).status, 404);
  assert.deepEqual(push.getUserSubscriptions(1), [subscription]);
  const listing = await request('/push/subscriptions');
  assert.equal(listing.headers.get('cache-control'), 'private, no-store');
  assert.deepEqual(await listing.json(), { success: true, subscriptions: [subscription.endpoint] });
  assert.deepEqual((await (await request('/push/subscriptions', undefined, 2)).json()).subscriptions, []);
  assert.equal((await request('/push/subscribe', { subscription: updated })).status, 200);
  assert.deepEqual(push.getUserSubscriptions(1), [updated]);
  assert.equal((await request('/push/unsubscribe', updated)).status, 200);
  assert.deepEqual(push.getUserSubscriptions(1), []);
});

test('delivery honors current permissions and only prunes expired endpoints', async t => {
  let statusCode = 200;
  const send = t.mock.method(webPush, 'sendNotification', async () => {
    if (statusCode !== 200) throw { statusCode };
  });
  assert.equal((await request('/push/test', {})).status, 409);
  assert.ok(push.saveSubscription(2, subscription, 'browser'));
  db.exec("UPDATE push_subscriptions SET last_used_at = datetime('now', '-95 days')");
  const payload = { title: 'title', body: 'body' };
  assert.equal(await push.sendNotificationToUser(2, payload, 'passwordChanged'), 0);
  db.exec('UPDATE users SET is_active = 0 WHERE id = 2');
  assert.equal(await push.sendNotificationToUser(2, payload), 0);
  assert.equal(send.mock.callCount(), 0);
  db.exec('UPDATE users SET is_active = 1 WHERE id = 2');
  assert.equal(await push.sendNotificationToUser(2, payload), 1);
  assert.equal(push.cleanupOldSubscriptions(), 0);
  statusCode = 401;
  assert.equal((await request('/push/test', {}, 2)).status, 409);
  assert.equal(push.getUserSubscriptions(2).length, 1);
  statusCode = 410;
  assert.equal((await request('/push/test', {}, 2)).status, 409);
  assert.equal(push.getUserSubscriptions(2).length, 0);
});

test('reading preferences is side-effect free and updates preserve existing opt-outs', async () => {
  const current = await (await request('/prefs')).json();
  assert.equal(current.preferences.albumCreated, true);
  assert.ok(!('obsolete' in current.preferences));
  assert.deepEqual(readConfig(), config);
  for (const preferences of [[], { obsolete: true }, { albumCreated: 'false' }]) {
    assert.equal((await request('/prefs', { preferences })).status, 400);
  }
  assert.deepEqual(readConfig(), config);
  assert.equal((await request('/prefs', { preferences: { albumCreated: false } })).status, 200);
  const saved = readConfig().notificationPreferences;
  assert.equal(saved.userInvited, false);
  assert.equal(saved.albumCreated, false);
  assert.ok(!('obsolete' in saved));
  assert.equal((await request('/prefs/reset', {})).status, 200);
  assert.equal(readConfig().notificationPreferences.userInvited, true);
});

test('account email escapes HTML, preserves plain text and rejects address lists', async t => {
  const messages: any[] = [];
  const transport = t.mock.method(nodemailer, 'createTransport', () => ({
    sendMail: async (mail: unknown) => messages.push(mail)
  }));
  const to = 'recipient@example.com';
  const name = '<b>Name</b> $& {{siteName}}';
  assert.equal(await email.sendInvitationEmail(to + ',other@example.com', 'token', name), false);
  assert.equal(await email.sendPasswordResetEmail(to + '\r\nBcc: other@example.com', 'token', name), false);
  assert.equal(messages.length, 0);
  assert.ok(await email.sendInvitationEmail(to, 'token', name));
  assert.ok(await email.sendPasswordResetEmail(to, 'token', name));
  assert.ok(await email.sendTestEmail(to));
  const options = transport.mock.calls[0].arguments[0];
  assert.ok(options && typeof options === 'object' && 'requireTLS' in options && options.requireTLS === true);
  for (const message of messages) {
    assert.equal(message.to.address, to);
    assert.ok(message.html.includes('A &amp; B &lt;studio&gt;'));
    assert.ok(!message.html.includes('<b>Name</b>'));
    assert.ok(message.text.includes('A & B <studio>'));
  }
  for (const message of messages.slice(0, 2)) {
    assert.ok(message.text.includes(name));
    assert.ok(message.html.includes('&lt;b&gt;Name&lt;/b&gt; $&amp; {{siteName}}'));
    assert.ok(message.html.includes('avatar') && message.html.includes('&quot;test.png'));
  }
  assert.ok(messages[0].html.includes('https://gallery.example/invite/token'));
  assert.ok(messages[1].html.includes('https://gallery.example/reset-password/token'));
});
