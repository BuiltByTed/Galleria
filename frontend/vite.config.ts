import { defineConfig, type Connect } from "vite";
import { getManifest, iconNames, findIcon } from '../shared/pwa.js';
import react from "@vitejs/plugin-react";
import { visualizer } from 'rollup-plugin-visualizer';
import fs from 'fs';
import { publicApiUrl, publicSiteUrl } from '../shared/deployment.js';
import path from 'path';
import { parse } from 'dotenv';

const root = path.resolve(__dirname, '..');
const envPath = path.join(root, '.env');
const deploymentEnv = {
  ...(fs.existsSync(envPath) ? parse(fs.readFileSync(envPath)) : {}),
  ...process.env,
};
const dataDir = path.resolve(root, deploymentEnv.DATA_DIR || 'data');
const configPath = path.join(dataDir, 'config.json');
interface BuildConfig {
  environment?: {
    frontend?: { port?: number; apiUrl?: string; siteUrl?: string };
    backend?: { port?: number; allowedOrigins?: string[] };
  };
  branding?: { siteName?: string; avatarPath?: string };
  analytics?: { openobserve?: { enabled?: boolean } };
}

// Setup mode has no file yet. Do not silently build for localhost if a
// persisted deployment configuration exists but cannot be parsed.
const config: BuildConfig = fs.existsSync(configPath)
  ? JSON.parse(fs.readFileSync(configPath, 'utf8'))
  : {};
const envConfig = config.environment ?? {};
const apiUrl = publicApiUrl(envConfig, deploymentEnv);
const port = envConfig.frontend?.port || 3000;
const siteUrl = publicSiteUrl(envConfig, deploymentEnv) || `http://localhost:${port}`;
const hmrHost = new URL(siteUrl).hostname;
const isRemoteDev = !['localhost', '127.0.0.1', '[::1]'].includes(hmrHost);
const proxy = {
  target: deploymentEnv.BACKEND_INTERNAL_URL || `http://127.0.0.1:${envConfig.backend?.port || 3001}`,
  changeOrigin: false,
  xfwd: true,
};

const siteName = config.branding?.siteName || 'Galleria';

function installLocalRoutes({ middlewares }: { middlewares: Connect.Server }) {
  middlewares.use((req, res, next) => {
    if (req.method !== 'GET' && req.method !== 'HEAD') return next();
    let url: string;
    try {
      url = path.posix.normalize(decodeURIComponent(req.url?.split('?')[0] || '').replaceAll('\\', '/'));
    } catch {
      res.statusCode = 400;
      res.end();
      return;
    }
    if (url === '/health' || url === '/manifest.json') {
      res.setHeader('Content-Type', 'application/json');
      res.setHeader('Cache-Control', 'no-store');
      res.end(JSON.stringify(url === '/health'
        ? { status: 'ok', message: 'Frontend server is running' }
        : getManifest(siteName)));
      return;
    }
    const filename = url.slice(1);
    if (iconNames.includes(filename)) {
      const icon = findIcon(filename, dataDir, path.join(__dirname, 'public'));
      if (!icon) {
        res.statusCode = 404;
        res.end();
        return;
      }
      res.setHeader('Content-Type', 'image/png');
      res.setHeader('Cache-Control', 'no-cache');
      fs.createReadStream(icon).on('error', next).pipe(res);
      return;
    }
    // Never serve a stale album snapshot when previewing an existing build.
    if (/^\/(albums-data|homepage-prerendered\.html|stats\.html)(?:\/|$)/i.test(url)) {
      res.statusCode = 404;
      res.end();
      return;
    }
    if (url === '/primes' || url === '/primes/') req.url = '/primes/index.html';
    next();
  });
}

export default defineConfig({
  plugins: [
    react(),
    {
      name: 'development-routes',
      configureServer: installLocalRoutes,
      configurePreviewServer: installLocalRoutes,
    },
    // Bundle reports expose server paths and the dependency graph. Keep
    // them outside the public build even when explicitly requested.
    deploymentEnv.ANALYZE === 'true' && visualizer({
      filename: path.join(root, 'build/bundle-report.html'),
      open: false,
      gzipSize: true,
      brotliSize: false,
    }),
  ],
  define: {
    // Inject config values from config.json for both dev and build
    // In OOBE mode, runtime API URL will be injected by server via <script> tag
    'import.meta.env.VITE_API_URL': JSON.stringify(apiUrl),
    'import.meta.env.VITE_SITE_URL': JSON.stringify(siteUrl),
    'import.meta.env.VITE_SITE_NAME': JSON.stringify(siteName),
    'import.meta.env.VITE_ANALYTICS_ENABLED': JSON.stringify(String(config.analytics?.openobserve?.enabled || false)),
    // Additional values for HTML meta tags
    'import.meta.env.VITE_SITE_URL_FULL': JSON.stringify(siteUrl),
    'import.meta.env.VITE_API_URL_FULL': JSON.stringify(apiUrl),
    'import.meta.env.VITE_AVATAR_PATH': JSON.stringify(config.branding?.avatarPath || '/photos/avatar.png'),
    // Map LOG_LEVEL to VITE_LOG_LEVEL so we only need one variable
    'import.meta.env.VITE_LOG_LEVEL': JSON.stringify(deploymentEnv.LOG_LEVEL || 'info'),
  },
  build: {
    cssCodeSplit: false, // CRITICAL: Keep all CSS in one file to prevent loading issues
    rollupOptions: {
      output: {
        manualChunks: {
          // Let Rollup split lazy admin routes. Grouping charts with shared
          // React helpers would preload the charts on every public page.
          'react-vendor': ['react', 'react-dom', 'react-router-dom'],
        },
      },
    },
    // HLS is loaded only when playing video.
    chunkSizeWarningLimit: 550,
  },
  css: {
    devSourcemap: true,
  },
  server: {
    host: isRemoteDev ? '0.0.0.0' : '127.0.0.1',
    port,
    strictPort: false,
    allowedHosts: [hmrHost],
    // Vite otherwise treats the entire monorepo as its development root,
    // including the backend's config, database and private original media.
    fs: {
      allow: [__dirname, path.join(root, 'node_modules'), path.join(root, 'shared')],
      deny: ['.env', '.env.*', '*.{crt,pem}', '**/.git/**', '**/frontend/dist/**', '**/albums-data/**'],
    },
    proxy: {
      '^/(api|photos|optimized|videos|logs|sitemap\\.xml|robots\\.txt)(?=/|[?]|$)': proxy,
      '^/notifications(?=/|[?]|$)': {
        ...proxy,
        rewrite: url => url.replace(/^\/notifications/, '/api/push-notifications'),
      },
    },
    hmr: {
      host: hmrHost,
    },
  },
});
