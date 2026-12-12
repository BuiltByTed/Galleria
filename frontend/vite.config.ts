import { defineConfig, type Connect } from "vite";
import { getManifest, iconNames, findIcon } from '../shared/pwa.js';
import react from "@vitejs/plugin-react";
import { visualizer } from 'rollup-plugin-visualizer';
import fs from 'fs';
import { normalizeOrigin, publicApiUrl, publicSiteUrl } from '../shared/deployment.js';
import path from 'path';
import { parse } from 'dotenv';

const root = path.resolve(__dirname, '..');
const envPath = path.join(root, '.env');
interface BuildConfig {
  environment?: {
    frontend?: { apiUrl?: string; siteUrl?: string };
    backend?: { port?: number; allowedOrigins?: string[] };
  };
  branding?: { siteName?: string; avatarPath?: string };
  analytics?: { openobserve?: { enabled?: boolean } };
}

function localRoutes(siteName: string, dataDir: string): Connect.NextHandleFunction {
  return (req, res, next) => {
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
  };
}

export default defineConfig(({ command }) => {
  // Only local development needs to read the installation. Rust supplies
  // runtime branding and URLs when it serves the built client.
  const deploymentEnv: NodeJS.ProcessEnv = command === 'serve' ? {
    ...(fs.existsSync(envPath) ? parse(fs.readFileSync(envPath)) : {}),
    ...process.env,
  } : {};
  const dataDir = path.resolve(root, deploymentEnv.DATA_DIR || 'data');
  const configPath = path.join(dataDir, 'config.json');
  const config: BuildConfig = command === 'serve' && fs.existsSync(configPath)
    ? JSON.parse(fs.readFileSync(configPath, 'utf8'))
    : {};
  const envConfig = config.environment ?? {};
  const apiUrl = publicApiUrl(envConfig, deploymentEnv);
  // Rust owns the public gallery port and the legacy API port.
  const port = 5173;
  const siteUrl = publicSiteUrl(envConfig, deploymentEnv) || `http://localhost:${command === 'serve' ? port : 3000}`;
  const hmrHost = new URL(siteUrl).hostname;
  const isRemoteDev = !['localhost', '127.0.0.1', '[::1]'].includes(hmrHost);
  const backendPort = deploymentEnv.BACKEND_PORT || envConfig.backend?.port || 3001;
  const proxy = {
    target: normalizeOrigin(deploymentEnv.BACKEND_INTERNAL_URL) || normalizeOrigin(`http://127.0.0.1:${backendPort}`),
    changeOrigin: false,
    xfwd: true,
  };

  const siteName = config.branding?.siteName || 'Galleria';
  const installLocalRoutes = ({ middlewares }: { middlewares: Connect.Server }) => {
    middlewares.use(localRoutes(siteName, dataDir));
  };

  return {
    plugins: [
      react(),
      {
        name: 'development-routes',
        configureServer: installLocalRoutes,
        configurePreviewServer: installLocalRoutes,
      },
      // Bundle reports expose server paths and the dependency graph. Keep
      // them outside the public build even when explicitly requested.
      process.env.ANALYZE === 'true' && visualizer({
        filename: path.join(root, 'build/bundle-report.html'),
        open: false,
        gzipSize: true,
        brotliSize: false,
      }),
    ],
    define: {
      'import.meta.env.VITE_API_URL': JSON.stringify(apiUrl),
      'import.meta.env.VITE_API_URL_FULL': JSON.stringify(apiUrl),
      'import.meta.env.VITE_SITE_URL': JSON.stringify(siteUrl),
      'import.meta.env.VITE_SITE_NAME': JSON.stringify(siteName),
      'import.meta.env.VITE_ANALYTICS_ENABLED': JSON.stringify(String(config.analytics?.openobserve?.enabled || false)),
      'import.meta.env.VITE_AVATAR_PATH': JSON.stringify(config.branding?.avatarPath || '/photos/avatar.png'),
      // Map LOG_LEVEL to VITE_LOG_LEVEL so we only need one variable
      'import.meta.env.VITE_LOG_LEVEL': JSON.stringify(deploymentEnv.LOG_LEVEL || 'error'),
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
      // Vite otherwise treats the entire repository as its development root,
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
  };
});
