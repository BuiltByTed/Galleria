import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { createServer as createViteServer, loadConfigFromFile } from 'vite';

test('development uses the selected deployment and restricts file serving', async t => {
  const dataDir = mkdtempSync(path.join(tmpdir(), 'galleria-vite-'));
  const previous = process.env;
  t.after(() => {
    process.env = previous;
    rmSync(dataDir, { recursive: true, force: true });
  });
  process.env = {
    ...previous, DATA_DIR: dataDir, DOMAIN: '', FRONTEND_DOMAIN: '', BACKEND_DOMAIN: '',
    API_URL: '', BACKEND_INTERNAL_URL: '', BACKEND_PORT: '',
  };
  writeFileSync(path.join(dataDir, 'config.json'), JSON.stringify({
    environment: {
      frontend: { siteUrl: 'https://gallery.example.com', port: 4545 },
      backend: { port: 4546 },
      auth: { sessionSecret: 'private-test-value' },
    },
    branding: { siteName: 'Test Gallery' },
  }));

  const loaded = await loadConfigFromFile({ command: 'serve', mode: 'development' });
  assert.ok(loaded);
  const { define, server } = loaded.config;
  assert.equal(define?.['import.meta.env.VITE_SITE_NAME'], JSON.stringify('Test Gallery'));
  assert.ok(!JSON.stringify(define).includes('private-test-value'));
  assert.equal(server?.port, 5173);
  assert.deepEqual(server.allowedHosts, ['gallery.example.com']);
  assert.ok(server.fs?.allow);
  assert.ok(!server.fs.allow.includes(path.resolve('..')));

  const routes = Object.entries(server.proxy ?? {});
  const find = (url: string) => routes.find(([pattern]) => new RegExp(pattern).test(url))?.[1];
  for (const url of ['/logs', '/api/health', '/robots.txt', '/photos/album/test.png']) {
    const route = find(url);
    assert.ok(route && typeof route !== 'string');
    assert.equal(route.target, 'http://127.0.0.1:4546');
  }
  const notifications = find('/notifications/config');
  assert.ok(notifications && typeof notifications !== 'string');
  assert.equal(notifications.rewrite?.('/notifications/config?test=1'), '/api/push-notifications/config?test=1');
  assert.equal(find('/notifications-settings'), undefined);

  const vite = await createViteServer({
    server: { middlewareMode: true, hmr: false },
    optimizeDeps: { noDiscovery: true },
  });
  const http = createServer(vite.middlewares);
  t.after(async () => {
    http.closeAllConnections();
    http.close();
    await vite.close();
  });
  http.listen(0, '127.0.0.1');
  await once(http, 'listening');
  const address = http.address();
  assert.ok(address && typeof address !== 'string');
  const url = `http://127.0.0.1:${address.port}`;
  assert.equal((await (await fetch(url + '/health')).json()).status, 'ok');
  assert.equal((await (await fetch(url + '/manifest.json')).json()).name, 'Test Gallery');
  const icon = await fetch(url + '/icon-192.png');
  assert.equal(icon.headers.get('content-type'), 'image/png');
  assert.ok((await icon.arrayBuffer()).byteLength > 0);
  assert.equal((await fetch(url + '/albums-data/homepage.json')).status, 404);

  process.env.BACKEND_PORT = '4848';
  const customPort = await loadConfigFromFile({ command: 'serve', mode: 'development' });
  const route = Object.values(customPort?.config.server?.proxy ?? {})[0];
  assert.ok(route && typeof route !== 'string');
  assert.equal(route.target, 'http://127.0.0.1:4848');

  // A release build cannot depend on a local installation or its branding.
  writeFileSync(path.join(dataDir, 'config.json'), 'not a configuration');
  process.env.API_URL = 'https://development.example.com';
  const built = await loadConfigFromFile({ command: 'build', mode: 'production' });
  assert.equal(built?.config.define?.['import.meta.env.VITE_SITE_NAME'], JSON.stringify('Galleria'));
  assert.equal(built?.config.define?.['import.meta.env.VITE_API_URL'], JSON.stringify(''));
});
