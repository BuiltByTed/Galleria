import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { once } from 'node:events';
import { tmpdir } from 'node:os';
import path from 'node:path';
import express from 'express';
import { openObserveConnection } from '../utils/openobserve.js';

const dir = mkdtempSync(path.join(tmpdir(), 'galleria-telemetry-'));
test.after(() => rmSync(dir, { force: true, recursive: true }));
const origin = 'https://photos.example.test';
Object.assign(process.env, {
  DATA_DIR: dir, DOMAIN: origin, ALLOWED_ORIGINS: '', ANALYTICS_SERVICE_TOKEN: '',
  ANALYTICS_USERNAME: '', ANALYTICS_PASSWORD: '', GALLERIA_INSTALL_ANALYTICS: '',
});
const settings = {
  enabled: true, endpoint: 'https://logs.example.test/api', organization: 'team',
  stream: 'gallery', username: 'site', password: 'test',
};
const config = {
  environment: { backend: { port: 3001 }, frontend: {}, security: {}, auth: {} },
  analytics: { openobserve: settings },
};
const configPath = path.join(dir, 'config.json');
writeFileSync(configPath, JSON.stringify(config));
const { reloadConfig } = await import('../config.js');
const { default: router } = await import('./analytics.js');
const { sendInstallationEvent } = await import('../utils/installation-analytics.js');

test('OpenObserve builds a normalized API base and validates the stream identifier', () => {
  assert.equal(openObserveConnection(settings)?.baseUrl, 'https://logs.example.test/api/team');
  assert.equal(openObserveConnection({ ...settings, stream: 'invalid"stream' }), null);
  assert.equal(openObserveConnection({ ...settings, endpoint: 'file:///invalid' }), null);
  assert.equal(openObserveConnection({ ...settings, enabled: false }), null);
  assert.equal(openObserveConnection({ ...settings, password: '', serviceToken: 'test' })?.headers.Authorization, 'Bearer test');
});

test('tracking enforces origin and batch limits, filters fields and honors runtime opt-out', async t => {
  const request = fetch;
  let forwarded: Record<string, unknown>[] = [];
  const delivery = t.mock.method(globalThis, 'fetch', async (url: string, init: RequestInit) => {
    assert.equal(url, 'https://logs.example.test/api/team/gallery/_multi');
    forwarded = String(init.body).split('\n').map(line => JSON.parse(line));
    return new Response('ok');
  });
  const app = express();
  app.use(express.json(), router);
  const server = app.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => { server.close(); });
  const address = server.address();
  assert.ok(address && typeof address === 'object');
  const post = (body: unknown, source = origin) => request(`http://127.0.0.1:${address.port}/track`, {
    method: 'POST', headers: { 'Content-Type': 'application/json', ...(source ? { Origin: source } : {}) },
    body: JSON.stringify(body),
  });
  const event = {
    event_type: 'pageview', page_url: origin + '/shared/private?key=private',
    page_path: '/shared/private', referrer: origin + '/invite/private',
    user_email: 'private@example.test', client_ip: 'private', secret_key_hash: 'private',
  };
  assert.equal((await post(event, '')).status, 403);
  assert.equal((await post(event, 'https://other.example.test')).status, 403);
  assert.equal((await post(new Array(21).fill(event))).status, 400);
  assert.equal((await post([event, []])).status, 400);
  assert.equal(delivery.mock.callCount(), 0);
  assert.equal((await post(event)).status, 200);
  assert.equal(forwarded[0].page_path, '/shared');
  assert.equal(forwarded[0].referrer, origin);
  assert.equal(forwarded[0].client_ip, '127.0.0.1');
  assert.doesNotMatch(JSON.stringify(forwarded), /private/);
  writeFileSync(configPath, JSON.stringify({ ...config, analytics: { openobserve: { enabled: false } } }));
  reloadConfig();
  assert.equal((await post(event)).status, 200);
  assert.equal(delivery.mock.callCount(), 1);
});

test('installation reporting is off by default and sends only a timestamp and event once on opt-in', async t => {
  const delivery = t.mock.method(globalThis, 'fetch', async () => new Response('ok'));
  assert.equal(await sendInstallationEvent('installation_started'), false);
  assert.equal(delivery.mock.callCount(), 0);
  process.env.GALLERIA_INSTALL_ANALYTICS = 'true';
  assert.equal(await sendInstallationEvent('installation_started'), true);
  assert.equal(await sendInstallationEvent('installation_started'), false);
  assert.equal(delivery.mock.callCount(), 1);
  const init = delivery.mock.calls[0].arguments[1] as RequestInit;
  assert.deepEqual(Object.keys(JSON.parse(String(init.body))).sort(), ['event_type', 'timestamp']);
});

test('metrics require an active administrator and normalize legacy URLs and timezone buckets', async t => {
  writeFileSync(configPath, JSON.stringify(config));
  reloadConfig();
  const { initializeDatabase } = await import('../database.js');
  const { createUser, updateUser } = await import('../database-users.js');
  const { default: metrics } = await import('./metrics.js');
  const database = initializeDatabase();
  const user = createUser({ email: 'viewer@example.test', role: 'viewer', password: 'isolated local test' });
  const app = express();
  app.use((req, _res, next) => {
    req.session = { userId: user.id } as unknown as typeof req.session;
    next();
  });
  app.use(metrics);
  const server = app.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => { server.close(); database.close(); });
  const address = server.address();
  assert.ok(address && typeof address === 'object');
  const request = fetch;
  const get = (path: string) => request(`http://127.0.0.1:${address.port}${path}`);
  const upstream = t.mock.method(globalThis, 'fetch', async (_url: string, init: RequestInit) => {
    const sql = JSON.parse(String(init.body)).query.sql;
    if (sql.includes('GROUP BY page_path')) return Response.json({ hits: [
      { page_path: '/shared/private', views: 2 }, { page_path: '/shared/other', views: 3 },
    ] });
    if (sql.includes('GROUP BY referrer')) return Response.json({ hits: [
      { referrer: origin + '/reset-password/private', count: 4 },
    ] });
    if (sql.includes('GROUP BY hour_local')) {
      assert.match(sql, /\+ INTERVAL '345' MINUTE\) - INTERVAL '345' MINUTE/);
      return Response.json({ hits: [{ hour_local: '2026-01-01T05:15:00', pageviews: 2 }] });
    }
    return Response.json({ hits: [] });
  });
  for (const route of ['/stats', '/visitor-locations', '/pageviews-by-hour', '/visitors-over-time']) {
    assert.equal((await get(route)).status, 403);
  }
  updateUser(user.id, { role: 'admin' });
  assert.equal((await get('/stats?days=10000')).status, 400);
  assert.equal(upstream.mock.callCount(), 0);
  const response = await get('/stats?days=7');
  assert.equal(response.status, 200);
  assert.match(response.headers.get('cache-control') || '', /no-store/);
  const stats = await response.json();
  assert.deepEqual(stats.topPages, [{ page_path: '/shared', views: 5 }]);
  assert.deepEqual(stats.topReferrers, [{ referrer: origin, count: 4 }]);
  const hourly = await get('/pageviews-by-hour?timezoneOffset=5.75');
  assert.equal((await hourly.json()).hits[0].hour_local, '2026-01-01T05:15:00Z');
});
