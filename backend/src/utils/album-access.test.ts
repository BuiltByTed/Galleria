import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { once } from 'node:events';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import express, { type Express, type Request, type Router } from 'express';

const dataDir = mkdtempSync(path.join(tmpdir(), 'galleria-album-access-'));
const appRoot = path.join(dataDir, 'app-root');
const photosDir = path.join(dataDir, 'photos');
process.env.DATA_DIR = dataDir;

interface AccessResult {
  allowed: boolean;
  exists: boolean;
  reason: string;
}

interface AlbumAccessModule {
  getAlbumAccess(req: Request, albumName: string): AccessResult;
  isRequestAuthenticated(req: Request): boolean;
}

interface RequestOptions {
  authenticated?: boolean;
  /** Credential session userId override (defaults to active test user) */
  userId?: number;
  /** Passport-style session: isAuthenticated + req.user.email */
  passportEmail?: string;
  key?: string;
}

let albumAccess: AlbumAccessModule;
let imageMetadataRouter: Router;
let previewGridRouter: Router;
let albumsRouter: Router;
let shareLinksRouter: Router;
let videoRouter: Router;
let sitemapRouter: Router;
let staticRouter: Router;
let managerId = 0;
let generateStaticJSONFiles: (appRoot: string) => Promise<{ success: boolean; error?: string; albumCount?: number }>;
let shareKey = '';
let expiredShareKey = '';
let activeUserId = 0;
let inactiveUserId = 0;
const activeUserEmail = 'active@example.com';
const inactiveUserEmail = 'inactive@example.com';
const deletedUserEmail = 'deleted@example.com';

function request(options: RequestOptions = {}): Request {
  if (options.passportEmail) {
    return {
      isAuthenticated: () => true,
      user: { id: 'google-profile-id', email: options.passportEmail },
      session: { passport: { user: { id: 'google-profile-id', email: options.passportEmail } } },
      query: options.key ? { key: options.key } : {},
    } as unknown as Request;
  }

  const userId = options.userId ?? activeUserId;
  return {
    isAuthenticated: () => Boolean(options.authenticated),
    session: options.authenticated ? { userId } : {},
    query: options.key ? { key: options.key } : {},
  } as unknown as Request;
}

function createRouteApp(): Express {
  const app = express();

  app.set('photosDir', photosDir);
  app.set('appRoot', appRoot);
  app.set('videoDir', path.join(dataDir, 'video'));
  app.use(express.json());
  app.use((req, _res, next) => {
    const manager = req.get('x-test-auth') === 'manager';
    const authenticated = manager || req.get('x-test-auth') === '1';
    (req as any).isAuthenticated = () => authenticated;
    (req as any).session = authenticated ? { userId: manager ? managerId : activeUserId } : {};
    next();
  });
  app.use('/api/image-metadata', imageMetadataRouter);
  app.use('/api/preview-grid', previewGridRouter);
  app.use('/api/share-links', shareLinksRouter);
  app.use('/api/video', videoRouter);
  app.use('/api/static-json', staticRouter);
  app.use(sitemapRouter);
  app.use(albumsRouter);

  return app;
}

async function withRouteApp(assertions: (baseUrl: string) => Promise<void>): Promise<void> {
  const app = createRouteApp();
  const server = app.listen(0, '127.0.0.1');

  await once(server, 'listening');

  const address = server.address();
  assert.ok(address && typeof address === 'object');

  try {
    await assertions(`http://127.0.0.1:${(address as AddressInfo).port}`);
  } finally {
    await new Promise<void>((resolve, reject) => {
      server.close((err) => {
        if (err) {
          reject(err);
          return;
        }
        resolve();
      });
    });
  }
}

async function fetchRoute(baseUrl: string, pathname: string, options: { authenticated?: boolean } = {}): Promise<Response> {
  const headers: Record<string, string> = {};

  if (options.authenticated) {
    headers['x-test-auth'] = '1';
  }

  return fetch(`${baseUrl}${pathname}`, { headers });
}

test.after(() => {
  rmSync(dataDir, { recursive: true, force: true });
});

test.before(async () => {
  mkdirSync(path.join(photosDir, 'Published'), { recursive: true });
  mkdirSync(path.join(photosDir, 'Private'), { recursive: true });
  mkdirSync(appRoot, { recursive: true });
  writeFileSync(path.join(dataDir, 'config.json'), JSON.stringify({
    environment: {
      frontend: { port: 3000, apiUrl: 'http://localhost:3000' },
      backend: { port: 3001, allowedOrigins: ['http://localhost:3000'] },
      security: { allowedHosts: ['localhost:3000'], rateLimitWindowMs: 1000, rateLimitMaxRequests: 100 },
      logging: { level: 'error' },
      auth: {
        google: { enabled: false, clientId: '', clientSecret: '' },
        sessionSecret: 'test-session-secret',
        authorizedEmails: [],
      },
    },
    branding: { avatarPath: '/photos/avatar.png' },
    analytics: { enabled: false, openobserve: {} },
    externalLinks: [],
  }));

  const sharp = (await import('sharp')).default;
  await Promise.all([
    sharp({ create: { width: 4, height: 4, channels: 3, background: '#ffffff' } }).jpeg().toFile(path.join(photosDir, 'Published', 'published.jpg')),
    sharp({ create: { width: 4, height: 4, channels: 3, background: '#111111' } }).withExif({
      IFD0: { Make: 'Camera', Artist: 'Private name' },
      IFD3: { GPSLatitudeRef: 'N', GPSLatitude: '40/1 1/1 5/1', GPSLongitudeRef: 'W', GPSLongitude: '60/1 1/1 10/1' },
    }).jpeg().toFile(path.join(photosDir, 'Private', 'private.jpg')),
  ]);

  const database = await import('../database.js');
  const databaseUsers = await import('../database-users.js');
  albumAccess = await import('./album-access.js');
  imageMetadataRouter = (await import('../routes/image-metadata.js')).default;
  previewGridRouter = (await import('../routes/preview-grid.js')).default;
  albumsRouter = (await import('../routes/albums.js')).default;
  ({ default: staticRouter, generateStaticJSONFiles } = await import('../routes/static-json.js'));
  shareLinksRouter = (await import('../routes/share-links.js')).default;
  videoRouter = (await import('../routes/video.js')).default;
  sitemapRouter = (await import('../routes/sitemap.js')).default;

  const filmDir = path.join(dataDir, 'video', 'Private', 'private-video.mp4');
  mkdirSync(path.join(filmDir, '720p'), { recursive: true });
  writeFileSync(path.join(filmDir, 'master.m3u8'), '#EXTM3U\n720p/playlist.m3u8\n');
  writeFileSync(path.join(filmDir, '720p', 'playlist.m3u8'), '#EXTM3U\nsegment000.ts\n');
  writeFileSync(path.join(filmDir, '720p', 'segment000.ts'), 'segment');
  writeFileSync(path.join(filmDir, 'original.mp4'), '0123456789');
  const posterDir = path.join(dataDir, 'optimized', 'thumbnail', 'Private');
  mkdirSync(posterDir, { recursive: true });
  await sharp({ create: { width: 4, height: 4, channels: 3, background: '#ffee00' } })
    .jpeg().toFile(path.join(posterDir, 'private-video.jpg'));


  const db = database.initializeDatabase();
  // Users table is normally created during setup; create it here for auth checks
  db.exec(`
    CREATE TABLE IF NOT EXISTS users (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      email TEXT NOT NULL UNIQUE,
      password_hash TEXT,
      auth_methods TEXT NOT NULL DEFAULT '["google"]',
      mfa_enabled INTEGER NOT NULL DEFAULT 0,
      totp_secret TEXT,
      backup_codes TEXT,
      passkeys TEXT,
      google_id TEXT UNIQUE,
      name TEXT,
      picture TEXT,
      role TEXT NOT NULL DEFAULT 'viewer',
      is_active INTEGER NOT NULL DEFAULT 1,
      email_verified INTEGER NOT NULL DEFAULT 0,
      status TEXT NOT NULL DEFAULT 'active',
      invite_token TEXT UNIQUE,
      invite_expires_at TEXT,
      password_reset_token TEXT UNIQUE,
      password_reset_expires_at TEXT,
      created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
      updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
      last_login_at TEXT
    )
  `);

  const activeUser = databaseUsers.createUser({
    email: activeUserEmail,
    name: 'Active User',
    auth_methods: ['password'],
    email_verified: true,
    role: 'viewer',
  });
  activeUserId = activeUser.id;
  managerId = databaseUsers.createUser({
    email: 'manager@example.com',
    auth_methods: ['password'],
    email_verified: true,
    role: 'manager',
  }).id;

  const inactiveUser = databaseUsers.createUser({
    email: inactiveUserEmail,
    name: 'Inactive User',
    auth_methods: ['password'],
    email_verified: true,
    role: 'viewer',
  });
  inactiveUserId = inactiveUser.id;
  databaseUsers.updateUser(inactiveUserId, { is_active: false });

  // Create then delete so isRequestAuthenticated rejects leftover sessions
  const deletedUser = databaseUsers.createUser({
    email: deletedUserEmail,
    name: 'Deleted User',
    auth_methods: ['password'],
    email_verified: true,
    role: 'viewer',
  });
  databaseUsers.deleteUser(deletedUser.id);

  database.saveAlbum('Published', true);
  database.saveAlbum('Private', false);
  database.saveAlbum('OtherPrivate', false);
  database.saveImageMetadata('Published', 'published.jpg', 'Published Photo', 'Public description');
  database.saveImageMetadata('Published', 'published-video.mp4', 'Published Video', 'Public video', 'video');
  database.saveImageMetadata('Private', 'private.jpg', 'Private Photo', 'Secret description');
  database.saveImageMetadata('Private', 'private-video.mp4', 'Private Video', 'Secret video', 'video');
  database.saveImageMetadata('OtherPrivate', 'other.jpg', 'Other Private Photo', null);
  shareKey = database.createShareLink('Private', null).secret_key;
  expiredShareKey = database.createShareLink('Private', new Date(Date.now() - 60_000).toISOString()).secret_key;
});

test('allows public access to published albums', () => {
  const access = albumAccess.getAlbumAccess(request(), 'Published');

  assert.equal(access.allowed, true);
  assert.equal(access.reason, 'published');
});

test('denies anonymous access to unpublished albums without a valid share link', () => {
  const access = albumAccess.getAlbumAccess(request(), 'Private');

  assert.equal(access.allowed, false);
  assert.equal(access.exists, true);
  assert.equal(access.reason, 'denied');
});

test('allows authenticated access to unpublished albums', () => {
  const access = albumAccess.getAlbumAccess(request({ authenticated: true }), 'Private');

  assert.equal(access.allowed, true);
  assert.equal(access.reason, 'authenticated');
});

test('isRequestAuthenticated accepts live credential and passport sessions', () => {
  assert.equal(albumAccess.isRequestAuthenticated(request({ authenticated: true })), true);
  assert.equal(albumAccess.isRequestAuthenticated(request({ passportEmail: activeUserEmail })), true);
  assert.equal(albumAccess.isRequestAuthenticated(request()), false);
});

test('isRequestAuthenticated rejects deleted or inactive user sessions', () => {
  // Stale credential session pointing at a deleted user id
  assert.equal(
    albumAccess.isRequestAuthenticated(request({ authenticated: true, userId: 99999 })),
    false
  );

  // Inactive account still has a cookie
  assert.equal(
    albumAccess.isRequestAuthenticated(request({ authenticated: true, userId: inactiveUserId })),
    false
  );

  // Passport session whose email no longer maps to a user
  assert.equal(
    albumAccess.isRequestAuthenticated(request({ passportEmail: deletedUserEmail })),
    false
  );

  // Passport session for deactivated account
  assert.equal(
    albumAccess.isRequestAuthenticated(request({ passportEmail: inactiveUserEmail })),
    false
  );

  // Content path must deny unpublished album for deleted-user session
  const deletedAccess = albumAccess.getAlbumAccess(
    request({ authenticated: true, userId: 99999 }),
    'Private'
  );
  assert.equal(deletedAccess.allowed, false);
  assert.equal(deletedAccess.reason, 'denied');
});

test('allows share-link access only for the matching unexpired album', () => {
  const allowed = albumAccess.getAlbumAccess(request({ key: shareKey }), 'Private');
  const wrongAlbum = albumAccess.getAlbumAccess(request({ key: shareKey }), 'OtherPrivate');
  const expired = albumAccess.getAlbumAccess(request({ key: expiredShareKey }), 'Private');

  assert.equal(allowed.allowed, true);
  assert.equal(allowed.reason, 'share_link');
  assert.equal(wrongAlbum.allowed, false);
  assert.equal(wrongAlbum.reason, 'denied');
  assert.equal(expired.allowed, false);
  assert.equal(expired.reason, 'denied');
});

test('image metadata routes filter or deny unpublished albums unless authenticated or shared', async () => {
  await withRouteApp(async (baseUrl) => {
    const allResponse = await fetchRoute(baseUrl, '/api/image-metadata/all');
    assert.equal(allResponse.status, 200);
    const allMetadata = await allResponse.json() as Array<{ album: string; filename: string }>;
    assert.deepEqual(new Set(allMetadata.map(item => item.album)), new Set(['Published']));

    const sharedAllResponse = await fetchRoute(baseUrl, `/api/image-metadata/all?key=${shareKey}`);
    assert.equal(sharedAllResponse.status, 200);
    const sharedAllMetadata = await sharedAllResponse.json() as Array<{ album: string }>;
    assert.deepEqual(new Set(sharedAllMetadata.map(item => item.album)), new Set(['Private', 'Published']));

    const privateAlbumResponse = await fetchRoute(baseUrl, '/api/image-metadata/album/Private');
    assert.equal(privateAlbumResponse.status, 403);

    const sharedAlbumResponse = await fetchRoute(baseUrl, `/api/image-metadata/album/Private?key=${shareKey}`);
    assert.equal(sharedAlbumResponse.status, 200);
    const sharedAlbumMetadata = await sharedAlbumResponse.json() as Array<{ filename: string }>;
    assert.deepEqual(new Set(sharedAlbumMetadata.map(item => item.filename)), new Set(['private.jpg', 'private-video.mp4']));

    const privateImageResponse = await fetchRoute(baseUrl, '/api/image-metadata/Private/private.jpg');
    assert.equal(privateImageResponse.status, 403);

    const authenticatedImageResponse = await fetchRoute(baseUrl, '/api/image-metadata/Private/private.jpg', { authenticated: true });
    assert.equal(authenticatedImageResponse.status, 200);

    const sharedImageResponse = await fetchRoute(baseUrl, `/api/image-metadata/Private/private.jpg?key=${shareKey}`);
    assert.equal(sharedImageResponse.status, 200);
    const sharedImageMetadata = await sharedImageResponse.json() as { title: string };
    assert.equal(sharedImageMetadata.title, 'Private Photo');
  });
});

test('preview grid route denies unpublished albums anonymously and allows valid share links', async () => {
  await withRouteApp(async (baseUrl) => {
    const anonymousPrivateResponse = await fetchRoute(baseUrl, '/api/preview-grid/album/Private');
    assert.equal(anonymousPrivateResponse.status, 403);

    const publishedResponse = await fetchRoute(baseUrl, '/api/preview-grid/album/Published');
    assert.equal(publishedResponse.status, 200);
    assert.match(publishedResponse.headers.get('content-type') ?? '', /^image\/jpeg/);

    const sharedPrivateResponse = await fetchRoute(baseUrl, `/api/preview-grid/album/Private?key=${shareKey}`);
    assert.equal(sharedPrivateResponse.status, 200);
    assert.match(sharedPrivateResponse.headers.get('content-type') ?? '', /^image\/jpeg/);
  });
});

test('EXIF and video metadata routes check album access before file existence', async () => {
  await withRouteApp(async (baseUrl) => {
    const privateExifResponse = await fetchRoute(baseUrl, '/api/photos/Private/missing.jpg/exif');
    assert.equal(privateExifResponse.status, 403);

    const publishedExifResponse = await fetchRoute(baseUrl, '/api/photos/Published/missing.jpg/exif');
    assert.equal(publishedExifResponse.status, 404);

    const sharedExifResponse = await fetchRoute(baseUrl, `/api/photos/Private/private.jpg/exif?key=${shareKey}`);
    assert.equal(sharedExifResponse.status, 200);
    assert.deepEqual(await sharedExifResponse.json(), { Make: 'Camera' });
    const managerExif = await fetch(baseUrl + '/api/photos/Private/private.jpg/exif', { headers: managerHeaders });
    const privateData = await managerExif.json();
    assert.ok(Number.isFinite(privateData.latitude) && Number.isFinite(privateData.longitude));
    assert.equal(privateData.Artist, undefined);

    const privateVideoResponse = await fetchRoute(baseUrl, '/api/videos/Private/missing.mp4/metadata');
    assert.equal(privateVideoResponse.status, 403);

    const authenticatedVideoResponse = await fetchRoute(baseUrl, '/api/videos/Private/missing.mp4/metadata', { authenticated: true });
    assert.equal(authenticatedVideoResponse.status, 404);
  });
});

test('static JSON generation removes stale unpublished album files', async () => {
  const outputDir = path.join(appRoot, 'frontend', 'dist', 'albums-data');
  mkdirSync(outputDir, { recursive: true });
  writeFileSync(path.join(outputDir, 'Private.json'), JSON.stringify([['private.jpg', 'Private Photo']]));

  const result = await generateStaticJSONFiles(appRoot);

  assert.equal(result.success, true);
  assert.equal(result.albumCount, 1);
  assert.equal(existsSync(path.join(outputDir, 'Private.json')), false);
  assert.equal(existsSync(path.join(outputDir, 'Published.json')), true);

  const albumsList = JSON.parse(readFileSync(path.join(outputDir, 'albums-list.json'), 'utf8'));
  assert.deepEqual(albumsList, ['Published']);
});

const managerHeaders = { 'x-test-auth': 'manager', 'content-type': 'application/json' };

test('a video share shows just that video and keeps its key private on all playback requests', async () => {
  const filename = 'private-video.mp4';
  await withRouteApp(async base => {
    const create = (data: Record<string, unknown>) => fetch(base + '/api/share-links/create', {
      method: 'POST', headers: managerHeaders, body: JSON.stringify({ album: 'Private', ...data })
    });
    for (const expirationMinutes of [0, -1, '60', 0.5, 1e15]) {
      assert.equal((await create({ expirationMinutes })).status, 400);
    }
    assert.equal((await create({ videoFilename: null })).status, 400);
    assert.equal((await create({ videoFilename: 'private.jpg' })).status, 404);
    const created = await create({ videoFilename: filename, expirationMinutes: null });
    assert.equal(created.status, 200);
    const { shareLink } = await created.json();
    const key = shareLink.secretKey;
    assert.equal(shareLink.videoFilename, filename);

    const listed = await fetch(base + '/api/share-links/album/Private?videoFilename=' + filename, { headers: managerHeaders });
    const list = await listed.json();
    assert.equal(list.videoFilename, filename);
    assert.deepEqual(list.shareLinks.map((link: { id: number }) => link.id), [shareLink.id]);
    const albums = await fetch(base + '/api/share-links/album/Private', { headers: managerHeaders });
    assert.ok((await albums.json()).shareLinks.every((link: { videoFilename: string | null }) => link.videoFilename === null));

    const shared = await fetchRoute(base, '/api/shared/' + key);
    const data = await shared.json();
    assert.equal(data.videoFilename, filename);
    assert.deepEqual(data.photos.map((photo: { id: string }) => photo.id), ['Private/' + filename]);
    const preview = await fetchRoute(base, '/api/preview-grid/shared/' + key);
    assert.equal(preview.status, 200);
    assert.match(preview.headers.get('cache-control') ?? '', /no-store/);
    assert.ok(!preview.headers.get('etag')?.includes(key));
    const sharp = (await import('sharp')).default;
    const pixel = await sharp(Buffer.from(await preview.arrayBuffer())).resize(1, 1).raw().toBuffer();
    assert.ok(pixel[0] > 200 && pixel[1] > 200 && pixel[2] < 20, 'Preview contains only the video poster');

    for (const route of ['/api/albums/Private/photos', '/api/albums/Private/photos-json',
      '/api/image-metadata/album/Private', '/api/image-metadata/Private/private.jpg',
      '/api/preview-grid/album/Private', '/api/photos/Private/private.jpg/exif',
      '/api/video/Private/other.mp4/master.m3u8']) {
      assert.equal((await fetchRoute(base, route + '?key=' + key)).status, 403, route);
    }
    const all = await (await fetchRoute(base, '/api/image-metadata/all?key=' + key)).json();
    assert.ok(!all.some((item: { album: string }) => item.album === 'Private'));
    assert.equal((await fetchRoute(base, '/api/image-metadata/Private/' + filename + '?key=' + key)).status, 200);
    const root = '/api/video/Private/' + filename + '/';
    const playlist = await fetchRoute(base, root + '720p/playlist.m3u8?key=' + key);
    assert.equal(await playlist.text(), '#EXTM3U\nsegment000.ts?key=' + key + '\n');
    const segment = await fetchRoute(base, root + '720p/segment000.ts?key=' + key);
    assert.equal(await segment.text(), 'segment');
    assert.match(segment.headers.get('cache-control') ?? '', /private, no-store/);
    assert.equal((await fetch(base + '/api/share-links/' + shareLink.id + 'suffix', {
      method: 'DELETE', headers: managerHeaders
    })).status, 400);
    assert.equal((await fetch(base + '/api/share-links/' + shareLink.id, {
      method: 'DELETE', headers: managerHeaders
    })).status, 200);
    assert.equal((await fetchRoute(base, root + '720p/segment000.ts?key=' + key)).status, 403);
  });
});

test('the original video is manager-only and byte ranges remain valid at the edges', async () => {
  await withRouteApp(async base => {
    const url = base + '/api/video/Private/private-video.mp4/original.mp4';
    assert.equal((await fetch(url)).status, 401);
    assert.equal((await fetch(url, { headers: { 'x-test-auth': '1' } })).status, 403);
    const range = (range: string) => fetch(url, { headers: { ...managerHeaders, range } });
    for (const value of ['bytes=4-1', 'bytes=10-', 'bytes=wrong', 'bytes=-0', 'bytes=0-1,4-5']) {
      const response = await range(value);
      assert.equal(response.status, 416);
      assert.equal(response.headers.get('content-range'), 'bytes */10');
    }
    const suffix = await range('bytes=-3');
    assert.equal(suffix.status, 206);
    assert.equal(suffix.headers.get('content-range'), 'bytes 7-9/10');
    assert.equal(await suffix.text(), '789');
    assert.equal(await (await range('bytes=-50')).text(), '0123456789');
    const over = await range('bytes=8-100');
    assert.equal(over.status, 206);
    assert.equal(await over.text(), '89');
  });
});

test('album counts, downloads and compact data use current state, excluding metadata lookups from views', async () => {
  const db = await import('../database.js');
  await withRouteApp(async base => {
    const visitor = await (await fetchRoute(base, '/api/albums')).json();
    assert.deepEqual(visitor.albums.map((album: { name: string }) => album.name), ['Published']);
    assert.equal(visitor.albums[0].photoCount, undefined);
    const signedIn = await (await fetchRoute(base, '/api/albums', { authenticated: true })).json();
    assert.equal(signedIn.albums.find((album: { name: string }) => album.name === 'Private').photoCount, 2);

    const before = db.getAllAlbumViewCounts().get('Published')?.views ?? 0;
    const url = base + '/api/albums/Published/photos';
    const headers = { 'X-Meta-Injection': 'true' };
    const response = await fetch(url, { headers });
    assert.ok((await response.json()).photos.some((item: { download: string }) => item.download));
    assert.equal(db.getAllAlbumViewCounts().get('Published')?.views ?? 0, before);
    try {
      db.setAlbumDownloadsEnabled('Published', false);
      const updated = await fetch(url, { headers });
      assert.ok((await updated.json()).photos.every((item: { download: string }) => !item.download));
      const compact = await fetch(url + '-json');
      assert.ok((await compact.json()).every((row: unknown[]) => row[4] === 0));
      assert.equal(db.getAllAlbumViewCounts().get('Published')?.views, before + 1);
      db.setAlbumShowOnHomepage('Published', true);
      const homepage = () => fetchRoute(base, '/api/albums/homepage/photos-json').then(r => r.json());
      assert.equal((await homepage()).photos.length, 2);
      db.setAlbumPublished('Published', false);
      assert.equal((await homepage()).photos.length, 0);
      assert.equal((await fetch(url + '-json')).status, 403);
      assert.doesNotMatch(await (await fetchRoute(base, '/sitemap.xml')).text(), /Published/);
      assert.equal((await fetchRoute(base, '/api/static-json/status')).status, 401);
    } finally {
      db.setAlbumPublished('Published', true);
      db.setAlbumDownloadsEnabled('Published', true);
      db.setAlbumShowOnHomepage('Published', false);
    }
  });
});

test('metadata updates preserve movie type, refresh cached responses, and leave omitted fields intact', async () => {
  await withRouteApp(async base => {
    const album = base + '/api/albums/Private/photos';
    const getPhotos = async () => (await (await fetch(album, { headers: managerHeaders })).json()).photos;
    assert.equal((await getPhotos()).length, 2);
    const post = (data: Record<string, unknown>) => fetch(base + '/api/image-metadata', {
      method: 'POST', headers: managerHeaders, body: JSON.stringify({ album: 'Private', filename: 'private-video.mp4', ...data }),
    });
    assert.equal((await post({ title: ['bad type'] })).status, 400);
    assert.equal((await post({ filename: 'missing.jpg', title: 'Unlisted' })).status, 404);
    assert.equal((await post({ title: 'Changed' })).status, 200);
    const video = (await getPhotos()).find((item: { media_type: string }) => item.media_type === 'video');
    assert.equal(video.title, 'Changed');
    assert.equal(video.description, 'Secret video');
    await generateStaticJSONFiles(appRoot);
  });
});

test('unindexed files and symlinks are excluded from metadata reads', async () => {
  const db = await import('../database.js');
  symlinkSync(path.join(photosDir, 'Private', 'private.jpg'), path.join(photosDir, 'Published', 'linked.jpg'));
  db.saveImageMetadata('Published', 'linked.jpg', null, null);
  writeFileSync(path.join(photosDir, 'Published', 'unlisted.jpg'), 'not indexed');
  await withRouteApp(async base => {
    for (const name of ['linked.jpg', 'unlisted.jpg']) {
      assert.equal((await fetchRoute(base, '/api/photos/Published/' + name + '/exif')).status, 404);
    }
  });
});

test('a generation request during an active write schedules a second pass and both return the newest result', async () => {
  const { serializeGeneration } = await import('./serialize-generation.js');
  let runs = 0;
  let finish!: () => void;
  const barrier = new Promise<void>(resolve => { finish = resolve; });
  const generate = serializeGeneration(async () => {
    const pass = ++runs;
    await barrier;
    return pass;
  });
  const first = generate(appRoot);
  await Promise.resolve();
  const second = generate(appRoot);
  const third = generate(appRoot);
  assert.equal(runs, 1);
  finish();
  assert.deepEqual(await Promise.all([first, second, third]), [2, 2, 2]);
});
