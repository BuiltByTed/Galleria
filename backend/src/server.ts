/**
 * Main server file for the photography website backend.
 * This file sets up the Express server, configures middleware,
 * and defines the main routes for the application.
 */

import express, { Request, Response, NextFunction } from "express";
import cors from "cors";
import helmet from "helmet";
import rateLimit from "express-rate-limit";
import session from "express-session";
import { createRequire } from "module";
import passport from "passport";
import path from "path";
import { fileURLToPath } from "url";
import fs from "fs";
import { randomBytes } from "node:crypto";
import { isIP } from "node:net";
import { publicApiUrl, proxyTrust, trustsForwardingHeaders } from "../../shared/deployment.js";

// Import CommonJS module for session store
const require = createRequire(import.meta.url);
const SqliteStoreFactory = require("better-sqlite3-session-store");

// Import configuration
import config, {
  PORT,
  PHOTOS_DIR,
  OPTIMIZED_DIR,
  DATA_DIR,
  getConfigExists,
  isOriginAllowed,
  RATE_LIMIT_WINDOW_MS,
  RATE_LIMIT_MAX_REQUESTS,
  getLogLevel,
} from "./config.ts";
import { checkRequestOrigin, getSessionSecret, validateProductionSecurity } from "./security.ts";
import { initializeDatabase } from "./database.ts";
import { initPromise as i18nInitPromise } from './i18n.js';
import { initializePushNotifications } from './push-notifications.js';
import {
  initLogger,
  info,
  warn,
  error,
  debug,
  verbose,
} from "./utils/logger.ts";
import { getAlbumAccess, isRequestAuthenticated } from "./utils/album-access.ts";
import { parseOptimizedImage, resolveOptimizedImage } from "./utils/optimized-image.js";
import { getSessionCookieDomain } from "./utils/session-cookie-domain.ts";
import { downloadTrackingMiddleware } from './services/download-tracker.js';
import { startMilestoneTracking } from './services/milestone-tracker.js';

// Initialize logger early with config or environment variable
initLogger(getLogLevel());

// Import authentication middleware
import { requireAdmin } from "./auth/middleware.ts";

// Import route handlers
import albumsRouter from "./routes/albums.ts";
import albumManagementRouter from "./routes/album-management.ts";
import folderManagementRouter from "./routes/folder-management.ts";
import externalPagesRouter from "./routes/external-pages.ts";
import healthRouter from "./routes/health.ts";
import analyticsRouter from "./routes/analytics.ts";
import metricsRouter from "./routes/metrics.ts";
import sitemapRouter from "./routes/sitemap.ts";
import yearRouter from "./routes/year.ts";
import authRouter from "./routes/auth.ts";
import authExtendedRouter from "./routes/auth-extended.ts";
import externalLinksRouter from "./routes/external-links.ts";
import brandingRouter from "./routes/branding.ts";
import imageOptimizationRouter from "./routes/image-optimization.ts";
import videoOptimizationRouter from "./routes/video-optimization.ts";
import configRouter from "./routes/config.ts";
import imageMetadataRouter from "./routes/image-metadata.ts";
import aiTitlesRouter from "./routes/ai-titles.ts";
import systemRouter from "./routes/system.ts";
import shareLinksRouter from "./routes/share-links.ts";
import optimizationStreamRouter from "./routes/optimization-stream.ts";
import previewGridRouter from "./routes/preview-grid.ts";
import staticJsonRouter, {
  generateStaticJSONFiles,
} from "./routes/static-json.ts";
import setupRouter from "./routes/setup.ts";
import videoRouter from "./routes/video.ts";
import pushNotificationsRouter from "./routes/push-notifications.ts";
import notificationPreferencesRouter from "./routes/notification-preferences.ts";

// Get the current directory path for ES modules
const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

// Validate production security before starting (skip if in setup mode)
if (getConfigExists()) {
  validateProductionSecurity();
} else {
  info(
    "[Server] Setup mode detected - skipping production security validation"
  );
}

// Initialize Express application
const app = express();

// Trust proxy - required for production behind nginx/reverse proxy
// This allows express to read X-Forwarded-* headers correctly
app.set("trust proxy", proxyTrust());

// Match requestOrigin's nearest-proxy convention for Express's req.secure,
// req.hostname and session cookies, including direct split-domain requests.
app.use((req, _res, next) => {
  if (trustsForwardingHeaders(req)) {
    for (const header of ["x-forwarded-host", "x-forwarded-proto", "x-forwarded-for"]) {
      const value = req.headers[header];
      if (typeof value === "string") req.headers[header] = value.split(",").pop()!.trim();
    }
  }
  next();
});

// Request logging middleware (verbose level)
app.use((req, res, next) => {
  // Skip logging for static assets (photos, optimized, fonts, etc.)
  const isStaticAsset =
    req.path.startsWith("/photos/") ||
    req.path.startsWith("/optimized/") ||
    req.path.startsWith("/fonts/") ||
    req.path.startsWith("/favicon.ico");

  if (!isStaticAsset) {
    // The shared logger redacts token-bearing paths. Never log query strings.
    verbose(`[HTTP] ${req.method} ${req.path} - ${req.ip || req.socket.remoteAddress}`);
  }
  next();
});

// Redirect split-domain HTTP requests only to the configured HTTPS API.
const apiOrigin = publicApiUrl(config);
if (apiOrigin.startsWith("https://")) {
  app.use((req, res, next) => {
    const host = (req.hostname || "").replace(/^\[|\]$/g, "");
    if (!req.secure && !isIP(host) && host !== "localhost") {
      if (!req.originalUrl.startsWith("/")) return res.sendStatus(400);
      return res.redirect(308, apiOrigin + req.originalUrl);
    }
    next();
  });
}

let photosDir = PHOTOS_DIR;
let optimizedDir = OPTIMIZED_DIR;
let videoDir = path.join(DATA_DIR, "video");

// Resolve symlinks to get the real path (important for macOS TCC permissions)
try {
  photosDir = fs.realpathSync(photosDir);
  debug("[Server] Photos directory (real path):", photosDir);
} catch (err) {
  warn("[Server] Could not resolve photos directory:", photosDir);
}

try {
  optimizedDir = fs.realpathSync(optimizedDir);
  debug("[Server] Optimized directory (real path):", optimizedDir);
} catch (err) {
  warn("[Server] Could not resolve optimized directory:", optimizedDir);
}

try {
  videoDir = fs.realpathSync(videoDir);
  debug("[Server] Video directory (real path):", videoDir);
} catch (err) {
  // Video dir might not exist yet, that's okay
  debug("[Server] Video directory not resolved (may not exist yet):", videoDir);
}

// Verify directory paths exist
if (!fs.existsSync(photosDir)) {
  warn("[Server] Photos directory does not exist:", photosDir);
}
if (!fs.existsSync(optimizedDir)) {
  warn("[Server] Optimized directory does not exist:", optimizedDir);
}
if (!fs.existsSync(videoDir)) {
  debug("[Server] Video directory does not exist (will be created on first video upload):", videoDir);
}

// Configure security middleware
// Set security headers
app.use(
  helmet({
    crossOriginResourcePolicy: { policy: "cross-origin" }, // Allow images to be loaded from different origins
    // API and media responses never need executable content.
    contentSecurityPolicy: {
      useDefaults: false,
      directives: {
        defaultSrc: ["'none'"],
        baseUri: ["'none'"],
        formAction: ["'none'"],
        frameAncestors: ["'none'"],
      },
    },
    frameguard: { action: "deny" }, // X-Frame-Options: DENY (prevent clickjacking)
    noSniff: true, // X-Content-Type-Options: nosniff (prevent MIME type sniffing)
    referrerPolicy: { policy: "strict-origin-when-cross-origin" }, // Referrer-Policy
    hsts: {
      maxAge: 31536000, // 1 year
      includeSubDomains: true,
      preload: true,
    },
  })
);

// Configure CORS with specific origins
app.use(
  cors({
    origin: (origin, callback) => callback(null, isOriginAllowed(origin)),
    credentials: true,
    methods: ["GET", "POST", "PUT", "PATCH", "DELETE", "OPTIONS"],
    allowedHeaders: [
      "Content-Type",
      "Authorization",
      "X-Analytics-Signature",
      "X-CSRF-Token",
      "Cache-Control",
    ],
  })
);

// Rate limiting to prevent abuse
// Allow up to configured requests per window - normal users won't hit this
const limiter = rateLimit({
  windowMs: RATE_LIMIT_WINDOW_MS,
  max: RATE_LIMIT_MAX_REQUESTS,
  message: { error: "Too many requests. Please try again later." },
  standardHeaders: true,
  legacyHeaders: false,
  // Paths are relative to the /api mount. Keep health checks available.
  skip: req => req.method === "GET" && req.path === "/health",
});

const authenticationLimit = {
  windowMs: 15 * 60 * 1000,
  max: 10,
  message: { error: "Too many authentication attempts. Please try again after 15 minutes." },
  standardHeaders: true,
  legacyHeaders: false,
};
const authLimiter = rateLimit({ ...authenticationLimit, skipSuccessfulRequests: true });
// Challenge issuance, reset emails, and OAuth redirects intentionally return
// success. Give each flow a separate budget and count every response.
const passkeyAuthLimiter = rateLimit(authenticationLimit);
const resetRequestLimiter = rateLimit(authenticationLimit);
const googleLimiter = rateLimit(authenticationLimit);

app.use(["/api", "/optimized", "/logs"], (_req, res, next) => {
  res.set("Cache-Control", "private, no-store");
  next();
});
app.use("/api", checkRequestOrigin, limiter);
app.use("/api/auth-extended/login", authLimiter);
app.post("/api/auth-extended/password-reset/request", resetRequestLimiter);
app.post("/api/auth-extended/password-reset/:token/complete", authLimiter);
app.get("/api/auth-extended/password-reset/:token", authLimiter);
app.use("/api/auth-extended/mfa", authLimiter);
app.use("/api/auth-extended/change-password", authLimiter);
app.use("/api/auth-extended/passkey/auth-options", passkeyAuthLimiter);
app.use("/api/auth-extended/passkey/auth-verify", passkeyAuthLimiter);
app.get("/api/auth/google", googleLimiter);
app.get("/api/auth/google/callback", authLimiter);

// Public branding is served before session middleware. A cacheable response
// must never include a rolling session cookie from a signed-in visitor.
app.get(["/photos/avatar.png", "/photos/avatar-header.webp"], (req, res) => {
  const header = path.join(photosDir, "avatar-header.webp");
  const file = req.path.endsWith("avatar-header.webp") && fs.existsSync(header)
    ? header : path.join(photosDir, "avatar.png");
  if (!fs.existsSync(file)) {
    res.status(404).json({ error: "Avatar not found" });
    return;
  }
  if (!res.hasHeader("Access-Control-Allow-Origin")) res.set("Access-Control-Allow-Origin", "*");
  res.set("Cache-Control", req.query.v ? "public, max-age=31536000, immutable" : "public, no-cache");
  res.sendFile(file);
});

// Parse JSON request bodies with size limit
app.use(express.json({ limit: "1mb" }));

// Initialize SQLite session store
const db = initializeDatabase();
const SqliteStore = SqliteStoreFactory(session);

// Initialize push notifications after database is ready
initializePushNotifications();

// Host-only cookies work for both single-origin and split-domain deployments.
// Cross-origin clients send credentials to the API host, never to sibling hosts.
const sessionStore = new SqliteStore({
  client: db,
  expired: {
    clear: true,
    intervalMs: 900000, // Clean up expired sessions every 15 minutes
  },
});
let activeSessionSecret: string;
let sessionMiddleware: ReturnType<typeof session>;
app.use((req, res, next) => {
  // OOBE publishes a permanent secret without restarting the container.
  const secret = getSessionSecret();
  if (secret !== activeSessionSecret) {
    activeSessionSecret = secret;
    sessionMiddleware = session({
      store: sessionStore,
      secret,
      resave: false,
      saveUninitialized: false,
      rolling: true, // Extend sessions during long uploads
      cookie: {
        httpOnly: true,
        maxAge: 24 * 60 * 60 * 1000,
        secure: "auto",
        sameSite: "lax",
      },
    });
  }
  sessionMiddleware(req, res, next);
});

// Migrate cookies stored by older versions. Preserve unauthenticated sessions
// carrying in-progress OAuth state. express-session handles missing sessions.
app.use((req, res, next) => {
  const cookie = req.session?.cookie;
  if (cookie) {
    if (cookie.domain && cookie.domain === getSessionCookieDomain(req.hostname || "")) {
      res.clearCookie("connect.sid", { domain: cookie.domain, path: "/", httpOnly: true });
    }
    delete cookie.domain;
    cookie.sameSite = "lax";
    cookie.secure = req.secure;
  }
  next();
});

// Initialize Passport for Google OAuth
app.use(passport.initialize());
app.use(passport.session());

// Always recheck access and file existence. Streaming avoids a second in-memory
// copy of each image and stale bytes after deletion, replacement, or renaming.
app.use("/optimized", async (req, res, next) => {
  if (req.method !== "GET" && req.method !== "HEAD") {
    res.set("Allow", "GET, HEAD").sendStatus(405);
    return;
  }
  const image = parseOptimizedImage(req.path);
  if (!image) {
    res.status(400).json({ error: "Invalid image path" });
    return;
  }
  const { size, album, filename } = image;
  const access = getAlbumAccess(req, album, size === "download" ? undefined : { poster: filename });
  if (!access.albumState) {
    res.status(404).json({ error: "Image not found" });
    return;
  }
  if (!access.allowed) {
    res.status(403).json({ error: "Access denied" });
    return;
  }
  if (size === "download" && !access.albumState.downloads_enabled && !isRequestAuthenticated(req)) {
    res.status(403).json({ error: "Downloads disabled" });
    return;
  }
  const file = await resolveOptimizedImage(optimizedDir, image);
  if (!file) {
    res.status(404).json({ error: "Image not found" });
    return;
  }
  res.set("Cache-Control", access.reason === "published" && size !== "download"
    ? "private, no-cache, must-revalidate" : "private, no-store");
  res.locals.optimizedFile = file;
  next();
}, downloadTrackingMiddleware, (_req, res) => {
  res.sendFile(res.locals.optimizedFile);
});

// Serve logs.html for /logs route (requires admin authentication)
app.get("/logs", requireAdmin, async (_req, res) => {
  const page = await fs.promises.readFile(path.join(__dirname, "../public/logs.html"), "utf8");
  const nonce = randomBytes(24).toString("base64");
  res.set("Content-Security-Policy", [
    "default-src 'none'", "base-uri 'none'", "frame-ancestors 'none'", "form-action 'none'",
    "connect-src 'self'", `script-src 'nonce-${nonce}'`, `style-src 'nonce-${nonce}'`,
  ].join("; "));
  res.type("html").send(page.replace(/<(script|style)>/g, `<$1 nonce="${nonce}">`));
});

// Store directory paths in app for use in routes
app.set("photosDir", photosDir);
app.set("optimizedDir", optimizedDir);
app.set("videoDir", videoDir);
app.set("appRoot", path.resolve(__dirname, "../../"));

// Register route handlers
// Note: CSRF protection is applied inside individual routers that need it
app.use("/api/setup", setupRouter);
// Mount authentication routes
// Legacy Passport-based routes (Google OAuth, status, logout)
app.use("/api/auth", authRouter);
// Extended auth routes (MFA, passkeys, user management, credentials)
app.use("/api/auth-extended", authExtendedRouter);
app.use("/api/external-links", externalLinksRouter);
app.use("/api/branding", brandingRouter);
app.use("/api/metrics", metricsRouter);
app.use("/api/image-optimization", imageOptimizationRouter);
app.use("/api/video-optimization", videoOptimizationRouter);
app.use("/api/config", configRouter);
app.use("/api/image-metadata", imageMetadataRouter);
app.use("/api/ai-titles", aiTitlesRouter);
app.use("/api/system", systemRouter);
app.use("/api/share-links", shareLinksRouter);
app.use("/api/optimization-stream", optimizationStreamRouter);
app.use("/api/preview-grid", previewGridRouter);
app.use("/api/static-json", staticJsonRouter);
app.use("/api/video", videoRouter);
app.use("/api/push-notifications", pushNotificationsRouter);
app.use("/api/notification-preferences", notificationPreferencesRouter);
app.use(albumsRouter);
app.use("/api/albums", albumManagementRouter);
app.use("/api/folders", folderManagementRouter);
app.use(externalPagesRouter);
app.use(healthRouter);
app.use("/api/analytics", analyticsRouter);
app.use(sitemapRouter);
app.use(yearRouter);

// 404 handler - must come after all routes
app.use((req, res) => {
  res.status(404).json({ error: "Not found" });
});

// Global error handler - must be last
app.use((err: any, req: Request, res: Response, next: NextFunction) => {
  if (res.headersSent) return next(err);
  const status = Number.isInteger(err.status) && err.status >= 400 && err.status < 600 ? err.status : 500;
  // Body-parser errors may include the entire request body, including credentials.
  if (status >= 500) error("[Server] Request failed", { status, method: req.method, code: err.code });
  res.status(status).json({
    error: status === 413 ? "Request too large" : status < 500 ? "Invalid request" : "Internal server error",
  });
});

// Start the server after i18n initialization
// For localhost, bind to 127.0.0.1 to avoid macOS permission issues
// For remote dev/production, bind to 0.0.0.0 to accept external connections
// Allow HOST environment variable to override
const isLocalhost = !!apiOrigin && new URL(apiOrigin).hostname === "localhost";
const bindHost = process.env.HOST || (isLocalhost ? "127.0.0.1" : "0.0.0.0");

// Wait for i18n to initialize before starting server
i18nInitPromise.then(() => {
  const server = app.listen(PORT, bindHost, () => {
    info(`Server is running on ${bindHost}:${PORT}`);
    info(`API URL: ${config.frontend.apiUrl}`);
    debug(`Photos directory: ${photosDir}`);

    process.send?.("ready");
  });

  // Allow large uploads and long-lived SSE while keeping normal header and
  // idle keep-alive deadlines. server.timeout alone does not extend requestTimeout.
  server.requestTimeout = 2 * 60 * 60 * 1000;
  server.timeout = server.requestTimeout;

  if (process.env.pm_id !== undefined) {
    let restarting = false;
    app.set("restartBackend", () => {
      if (restarting) return;
      restarting = true;
      server.close(() => process.exit(0));
      // Bound the drain period for long-lived SSE connections.
      setTimeout(() => process.exit(0), 30_000).unref();
    });
  }

  // A fresh setup can complete without a process restart.
  const startConfiguredServices = () => {
    startMilestoneTracking();
    import('./services/share-link-expiry-tracker.js')
      .then(({ startShareLinkExpiryTracking }) => startShareLinkExpiryTracking())
      .catch(err => error('[Startup] Failed to start share link expiry tracking:', err));

    generateStaticJSONFiles(app.get("appRoot"))
      .then(result => {
        if (result.success) info(`[Startup] Static JSON updated (${result.albumCount} albums)`);
        else error("[Startup] Failed to generate static JSON:", result.error);
      })
      .catch(err => error("[Startup] Failed to generate static JSON:", err));
  };
  if (getConfigExists()) startConfiguredServices();
  else app.once("setupComplete", startConfiguredServices);

  // Handle server errors
  server.on("error", (err: NodeJS.ErrnoException) => {
    if (err.code === "EADDRINUSE") {
      error(
        `Port ${PORT} is already in use. Please free the port or use a different one.`
      );
    } else if (err.code === "EACCES") {
      error(
        `Permission denied to bind to port ${PORT}. Try using a port above 1024.`
      );
    } else {
      error("[Server] Server error:", err);
    }
    process.exit(1);
  });
}).catch((err) => {
  error('[Server] Failed to initialize i18n:', err);
  process.exit(1);
});
