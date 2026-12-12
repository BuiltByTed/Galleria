import express from 'express';
import { randomBytes } from 'node:crypto';
import { isIP } from 'node:net';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import fs from 'node:fs';
import { normalizeOrigin, proxyTrust, publicApiUrl, publicSiteUrl, requestOrigin } from '../shared/deployment.js';
import { findIcon, getManifest, iconNames } from '../shared/pwa.js';
import { publicBranding, renderPage } from '../shared/render.js';
import { backendProxy, forwardingHeaders } from './proxy.js';
import { error, info, warn } from './logger.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const dist = path.join(__dirname, 'dist');
const indexPath = path.join(dist, 'index.html');
const dataDir = path.resolve(__dirname, '..', process.env.DATA_DIR || 'data');
const configPath = path.join(dataDir, 'config.json');
const backendTarget = normalizeOrigin(process.env.BACKEND_INTERNAL_URL) || 'http://127.0.0.1:3001';

let configFile;
let config;
let branding;
let isSetupMode;

function loadConfig() {
  const setup = !fs.existsSync(configPath);
  const next = setup
    ? { environment: { frontend: { port: 3000 }, security: {} } }
    : JSON.parse(fs.readFileSync(configPath, 'utf8'));

  // Validate before publishing the new snapshot. Keep serving the previous
  // configuration if a replacement is incomplete.
  const environment = next.environment;
  environment.frontend.apiUrl = publicApiUrl(environment);
  publicSiteUrl(environment);

  let avatar = null;
  const photoDir = path.join(dataDir, 'photos');
  const avatarPath = path.join(photoDir, 'avatar-header.webp');
  try {
    if (fs.lstatSync(photoDir, { throwIfNoEntry: false })?.isDirectory() &&
        fs.lstatSync(avatarPath, { throwIfNoEntry: false })?.isFile()) {
      avatar = `data:image/webp;base64,${fs.readFileSync(avatarPath, 'base64')}`;
    }
  } catch {
    warn('[Frontend] Failed to load header avatar');
  }

  branding = publicBranding(next.branding, avatar);
  configFile = next;
  config = environment;
  isSetupMode = setup;
}

loadConfig();
fs.watchFile(configPath, { interval: 1000 }, () => {
  try {
    if (fs.existsSync(configPath)) loadConfig();
  } catch {
    error('[Frontend] Failed to reload config, keeping previous configuration');
  }
});

const app = express();
app.disable('x-powered-by');
app.set('trust proxy', proxyTrust());
const port = process.env.PORT || config.frontend.port || 3000;

function matchesHost(hosts, host) {
  return Array.isArray(hosts) && hosts.some(value => typeof value === 'string' && value.toLowerCase() === host);
}

app.use((req, res, next) => {
  res.set({
    'X-Frame-Options': 'DENY',
    'X-Content-Type-Options': 'nosniff',
    'Referrer-Policy': 'strict-origin',
    'Permissions-Policy': 'geolocation=(), microphone=(), camera=()',
  });

  if (!req.originalUrl.startsWith('/')) return res.status(400).send('Invalid request path');
  let origin;
  try {
    origin = new URL(requestOrigin(req));
  } catch {
    return res.status(400).send('Invalid request origin');
  }
  res.locals.origin = origin.origin;
  const { host, hostname } = origin;
  const site = publicSiteUrl(config);
  const security = config.security || {};
  const direct = hostname === 'localhost' || isIP(hostname.replace(/^\[|\]$/g, ''));
  const redirect = matchesHost(security.redirectFrom, host) && security.redirectTo;

  if (!direct && !redirect && !isSetupMode && site && host !== new URL(site).host &&
      !matchesHost(security.allowedHosts, host)) {
    return res.status(400).send('Invalid host header');
  }

  // A Location must never derive its authority from an unvalidated host.
  if (redirect) {
    const target = normalizeOrigin(redirect);
    if (target.startsWith('https://')) return res.redirect(308, target + req.originalUrl);
  }
  if (!direct && site.startsWith('https://') && origin.protocol !== 'https:') {
    return res.redirect(308, site + req.originalUrl);
  }
  next();
});

app.get('/health', (req, res) => res.json({ status: 'ok', message: 'Frontend server is running' }));

// Use the backend's live publication checks even for the compact legacy URL.
// Never expose the generated JSON directory, snapshots or build reports.
app.get('/albums-data/homepage.json', backendProxy(backendTarget, () => '/api/albums/homepage/photos-json'));
app.use(['/albums-data', '/homepage-prerendered.html', '/stats.html'], (req, res) => res.sendStatus(404));

app.use(['/api', '/photos', '/optimized', '/videos', '/sitemap.xml', '/robots.txt', '/logs'], backendProxy(backendTarget));
app.use('/notifications', backendProxy(backendTarget, url => url.replace(/^\/notifications(?=\/|\?|$)/i, '/api/push-notifications')));

app.get('/manifest.json', (req, res) => {
  res.set('Cache-Control', 'no-cache').json(getManifest(branding.siteName));
});

for (const filename of iconNames) {
  app.get('/' + filename, (req, res) => {
    const icon = findIcon(filename, dataDir, dist);
    res.set('Cache-Control', 'no-cache');
    if (!icon) return res.sendStatus(404);
    res.sendFile(icon);
  });
}

app.use('/primes', (req, res, next) => {
  res.set('Content-Security-Policy', "default-src 'self'; style-src 'self' 'unsafe-inline'; object-src 'none'; frame-ancestors 'none'");
  next();
});

for (const directory of ['assets', 'fonts', 'primes']) {
  app.use('/' + directory, express.static(path.join(dist, directory), {
    index: directory === 'primes' ? 'index.html' : false,
    fallthrough: false,
  }));
}
app.get('/sw.js', (req, res) => {
  res.set('Cache-Control', 'no-cache');
  res.sendFile(path.join(dist, 'sw.js'));
});

function setCSPHeader(res, apiUrl, nonce) {
  const sources = apiUrl === res.locals.origin ? "'self'" : `'self' ${apiUrl}`;
  const directives = [
    "default-src 'self'",
    `script-src 'self' 'nonce-${nonce}'`,
    "style-src 'self' 'unsafe-inline'",
    "worker-src 'self' blob:",
    `img-src ${sources} data: blob: https://*.basemaps.cartocdn.com https://www.gravatar.com`,
    `media-src ${sources} blob:`,
    `connect-src ${sources}`,
    "object-src 'none'",
    "base-uri 'self'",
    "form-action 'self'",
    "frame-ancestors 'none'",
  ];
  res.set('Content-Security-Policy', directives.join('; '));
}

let cachedHomepage;

// A stale snapshot can contain names and titles of newly private albums.
// Check SQLite's WAL too, since commits may not touch gallery.db directly.
// Missing or unverifiable snapshots fall back to live, access-checked APIs.
function currentHomepage() {
  if (isSetupMode) return null;
  try {
    const filename = path.join(dist, 'homepage-prerendered.html');
    const stats = fs.statSync(filename, { throwIfNoEntry: false });
    if (!stats) return null;
    if (cachedHomepage?.mtime !== stats.mtimeMs || cachedHomepage.ino !== stats.ino) {
      const template = fs.readFileSync(filename, 'utf8');
      const timestamp = Date.parse(template.match(/<!-- Pre-rendered at ([\dT:.Z-]+) -->/)?.[1]);
      if (!Number.isFinite(timestamp) || !template.includes('<script nonce="__GALLERIA_NONCE__">')) return null;
      cachedHomepage = { template, timestamp, mtime: stats.mtimeMs, ino: stats.ino };
    }
    const db = path.join(dataDir, 'gallery.db');
    const inputs = [fs.statSync(db), fs.statSync(configPath), fs.statSync(indexPath),
      fs.statSync(db + '-wal', { throwIfNoEntry: false })];
    if (inputs.some(input => input && Math.max(input.mtimeMs, input.ctimeMs) >= cachedHomepage.timestamp)) {
      return null;
    }
    return cachedHomepage.template;
  } catch {
    return null;
  }
}

// Only request anonymous metadata from the internal backend. The browser's
// credentials must not turn unpublished albums into public social previews.
async function previewMetadata(req, apiUrl, siteUrl) {
  const shared = req.path.match(/^\/shared\/([a-f0-9]{64})\/?$/i);
  const album = req.path.match(/^\/album\/([^/]+)\/?$/);
  const video = req.path.match(/^\/video\/([^/]+)\/([^/]+)\/?$/);
  if (!shared && !album && !video) return null;

  try {
    const name = shared ? null : decodeURIComponent((album || video)[1]);
    if (name !== null && !/^[a-z0-9 _-]+$/i.test(name)) return null;
    const albumPath = encodeURIComponent(name);
    const endpoint = shared ? `/api/shared/${shared[1]}` : `/api/albums/${albumPath}/photos`;
    const response = await fetch(backendTarget + endpoint, {
      headers: { ...forwardingHeaders(req, new URL(apiUrl)), 'X-Meta-Injection': 'true' },
      redirect: 'error',
      signal: AbortSignal.timeout(3000),
    });
    if (!response.ok) {
      await response.body?.cancel();
      return null;
    }
    const data = await response.json();
    const photos = Array.isArray(data) ? data : data.photos;
    if (!Array.isArray(photos) || !photos.length) return null;
    const count = `${photos.length} item${photos.length === 1 ? '' : 's'}`;

    if (shared) {
      const title = data.videoFilename ? photos[0].title || 'Shared video' : `${data.album} - Shared Album`;
      return {
        title,
        description: data.videoFilename ? 'View this shared video.' : `View ${count} in the shared album ${data.album}.`,
        url: `${siteUrl}/shared/${shared[1]}`,
        image: `${apiUrl}/api/preview-grid/shared/${shared[1]}`,
        grid: true,
        type: 'article',
      };
    }

    const albumTitle = name.charAt(0).toUpperCase() + name.slice(1);
    const filename = video ? decodeURIComponent(video[2]) : req.query.photo;
    if (!filename) {
      return {
        title: albumTitle,
        description: `Explore ${count} in the ${albumTitle} album.`,
        url: `${siteUrl}/album/${albumPath}`,
        image: `${apiUrl}/api/preview-grid/album/${albumPath}`,
        grid: true,
        type: 'website',
      };
    }
    if (typeof filename !== 'string' || /[/\\]/.test(filename)) return null;
    const photo = photos.find(item => item.id === `${name}/${filename}`);
    if (!photo) return null;
    const title = photo.title || filename;
    const thumbnail = photo.media_type === 'video' ? filename.replace(/\.[^.]+$/, '.jpg') : filename;
    return {
      title: `${title} - ${albumTitle}`,
      description: `${title} from the ${albumTitle} album.`,
      url: video ? `${siteUrl}/video/${albumPath}/${encodeURIComponent(filename)}`
        : `${siteUrl}/album/${albumPath}?photo=${encodeURIComponent(filename)}`,
      image: `${apiUrl}/optimized/thumbnail/${albumPath}/${encodeURIComponent(thumbnail)}`,
      type: 'article',
    };
  } catch {
    // A missing, malformed or delayed preview must not block the SPA. Keep
    // share tokens, private titles and full request URLs out of the logs.
    warn('[Frontend] Preview unavailable');
    return null;
  }
}

// All SPA routes, including /index.html and successful social previews, share
// one response policy. Never expose token-bearing paths in same-origin referrers.
app.get(/^\/.*/, async (req, res) => {
  const apiUrl = publicApiUrl(config) || res.locals.origin;
  const siteUrl = publicSiteUrl(config, process.env, res.locals.origin);
  const nonce = randomBytes(18).toString('base64');
  const sensitive = /^\/(?:invite|reset-password|shared|admin|setup|auth|logs)(?:\/|$)/i.test(req.path);
  res.set('Cache-Control', 'private, no-cache, no-store, must-revalidate');
  if (sensitive) {
    res.set('Referrer-Policy', 'no-referrer');
    res.set('X-Robots-Tag', 'noindex, nofollow');
  }
  setCSPHeader(res, apiUrl, nonce);

  if (req.path === '/') {
    const homepage = currentHomepage();
    if (homepage) {
      res.set('X-Cache', 'HIT');
      return res.send(homepage
        .replace('<script nonce="__GALLERIA_NONCE__">', () => `<script nonce="${nonce}">`)
        .replaceAll('__GALLERIA_API_ORIGIN__', () => apiUrl)
        .replaceAll('__GALLERIA_SITE_ORIGIN__', () => siteUrl));
    }
  }

  const [template, preview] = await Promise.all([
    fs.promises.readFile(indexPath, 'utf8'),
    previewMetadata(req, apiUrl, siteUrl),
  ]);
  const publicGallery = /^\/(?:license|album\/[^/]+|video\/[^/]+\/[^/]+)?\/?$/i.test(req.path);
  res.send(renderPage(template, {
    siteUrl, apiUrl, nonce, sensitive, publicGallery, preview, branding,
    homepage: req.path === '/' && !isSetupMode,
    analyticsEnabled: configFile.analytics?.openobserve?.enabled,
  }));
});

app.use((err, req, res, next) => {
  if (res.headersSent) return next(err);
  const status = err.status === 404 || err.code === 'ENOENT' ? 404 : err.status === 400 ? 400 : 500;
  if (status === 500) error('[Frontend] Failed to serve request');
  res.set('Cache-Control', 'no-store').sendStatus(status);
});

const bindHost = process.env.HOST || (config.frontend.apiUrl && new URL(config.frontend.apiUrl).hostname === 'localhost'
  ? '127.0.0.1' : '0.0.0.0');
const server = app.listen(port, bindHost, () => {
  info(`[Frontend] Server running on ${bindHost}:${server.address().port}`);
  if (process.send) process.send('ready');
});
