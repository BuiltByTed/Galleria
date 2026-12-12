/**
 * Backend configuration - reads from DATA_DIR/config.json
 * This is the ONLY source of truth for all configuration
 */

import dotenv from "dotenv";
import crypto from 'node:crypto';
import { normalizeOrigin } from '../../shared/deployment.js';
import fs from "fs";
import path from "path";
import { fileURLToPath } from "url";
import { info, warn, error } from "./utils/logger.js";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const projectRoot = path.resolve(__dirname, "../..");
// Respect explicitly provided environment variables and existing backend-local
// files, then fall back to the same root .env used by Vite and PM2.
dotenv.config({
  path: [path.join(projectRoot, "backend/.env"), path.join(projectRoot, ".env")],
  quiet: true,
});

// Centralized data directory for all persistent data
// This allows easy Docker volume mounting at /data
export const DATA_DIR = path.resolve(projectRoot, process.env.DATA_DIR || "data");

// Load config.json (the single source of truth)
const configPath = path.join(DATA_DIR, "config.json");

// Default configuration for when config.json doesn't exist yet
const defaultConfig = {
  environment: {
    frontend: {
      port: 3000,
      apiUrl: "",
    },
    backend: {
      port: 3001,
      allowedOrigins: [],
    },
    security: {
      allowedHosts: ["localhost:3000"],
      rateLimitWindowMs: 1000,
      rateLimitMaxRequests: 100,
    },
    logging: {
      level: "info",
    },
    auth: {
      google: {
        enabled: false,
        clientId: "",
        clientSecret: "",
      },
      sessionSecret: crypto.randomBytes(32).toString('hex'),
      authorizedEmails: [],
    },
  },
  branding: {
    siteName: "Galleria",
    avatarPath: "/photos/avatar.png",
    primaryColor: "#4ade80",
    secondaryColor: "#22c55e",
    metaDescription: "Galleria",
    metaKeywords: "photography, portfolio",
    faviconPath: "/favicon.ico",
  },
  analytics: {
    scriptPath: "",
    openobserve: {
      enabled: false,
      endpoint: "",
      organization: "",
      stream: "website",
      username: "",
      password: "",
    },
  },
  externalLinks: [],
};

// Configuration state that can be reloaded
let fullConfig: any;
let configExists = false;

// Function to load/reload configuration
function loadConfig() {
  try {
    const parsed = JSON.parse(fs.readFileSync(configPath, "utf8"));
    const environment = parsed?.environment;
    if (!environment?.frontend || !environment.backend || !environment.security || !environment.auth) {
      throw new Error("Incomplete environment configuration");
    }
    // Apply secret overrides only to the in-memory copy. Runtime clients and
    // startup validation must use the same credentials.
    const google = environment.auth.google;
    const analytics = parsed.analytics?.openobserve;
    if (google && process.env.GOOGLE_CLIENT_SECRET) google.clientSecret = process.env.GOOGLE_CLIENT_SECRET;
    if (analytics) {
      if (process.env.ANALYTICS_USERNAME) analytics.username = process.env.ANALYTICS_USERNAME;
      if (process.env.ANALYTICS_PASSWORD) analytics.password = process.env.ANALYTICS_PASSWORD;
      if (process.env.ANALYTICS_SERVICE_TOKEN) analytics.serviceToken = process.env.ANALYTICS_SERVICE_TOKEN;
    }
    fullConfig = parsed;
    configExists = true;
    info("[Config] Loaded configuration from config.json");
    return true;
  } catch (err) {
    // A missing file on first start is the only way to enter setup mode.
    // Never discard a working configuration during an interrupted update.
    if (configExists) {
      error("[Config] Could not reload config.json, retaining previous configuration");
      return false;
    }
    if ((err as NodeJS.ErrnoException).code !== "ENOENT") {
      throw new Error("Could not load config.json. Check permissions and JSON structure before restarting.");
    }
    warn("[Config] config.json not found - using defaults for setup mode");
    fullConfig = defaultConfig;
    return false;
  }
}

// Load config on startup
loadConfig();

// Export hardcoded data directory paths (no longer configurable)
export const PHOTOS_DIR = path.join(DATA_DIR, "photos");
export const OPTIMIZED_DIR = path.join(DATA_DIR, "optimized");
export const DB_PATH = path.join(DATA_DIR, "gallery.db");

// Helper function to check if env var is actually set (not empty or sentinel values)
// Exported for use in other modules
export function isEnvSet(value: string | undefined): boolean {
  if (!value) return false;
  const trimmed = value.trim().toLowerCase();
  // Treat common "not set" sentinel values as unset
  return (
    trimmed !== "" &&
    trimmed !== "-" &&
    trimmed !== "notset" &&
    trimmed !== "none" &&
    trimmed !== "null"
  );
}

// Export dynamic getters for config values that can change
export function getAllowedOrigins(): string[] {
  const origins = new Set<string>();
  const add = (value: unknown) => {
    try {
      const origin = normalizeOrigin(value);
      if (origin) origins.add(origin);
    } catch {
      // Ignore invalid entries rather than accepting a URL with credentials or a path.
    }
  };

  const { FRONTEND_DOMAIN, BACKEND_DOMAIN, DOMAIN, API_URL, ALLOWED_ORIGINS } = process.env;
  add(FRONTEND_DOMAIN);
  add(DOMAIN);
  add(BACKEND_DOMAIN);
  add(API_URL);
  if (isEnvSet(ALLOWED_ORIGINS)) {
    ALLOWED_ORIGINS!.split(",").forEach(add);
  }
  if (!isEnvSet(FRONTEND_DOMAIN) && !isEnvSet(DOMAIN)) {
    add(fullConfig.environment.frontend.siteUrl);
    const saved = fullConfig.environment.backend.allowedOrigins;
    if (!isEnvSet(ALLOWED_ORIGINS) && Array.isArray(saved)) saved.forEach(add);
  }
  return [...origins];
}

/** Only explicitly configured HTTP(S) origins may receive credentialed CORS. */
export function isOriginAllowed(origin: string | undefined | null): boolean {
  if (!origin || !/^https?:\/\//i.test(origin)) return false;
  try {
    return getAllowedOrigins().includes(normalizeOrigin(origin));
  } catch {
    return false;
  }
}

// Export constants
export const PORT = process.env.PORT
  ? parseInt(process.env.PORT)
  : fullConfig.environment.backend.port;
export const RATE_LIMIT_WINDOW_MS =
  fullConfig.environment.security.rateLimitWindowMs;
export const RATE_LIMIT_MAX_REQUESTS =
  fullConfig.environment.security.rateLimitMaxRequests;

// Export function to check if config exists (dynamic, updated after reloadConfig)
export function getConfigExists(): boolean {
  return configExists;
}

// Export function to reload configuration (called after setup wizard completes)
export function reloadConfig() {
  info("🔄 Reloading configuration...");
  const success = loadConfig();
  if (success) {
    config = getCurrentConfig();
    info("✅ Configuration reloaded successfully");
  }
  return { success, configExists };
}

// Export log level getter
/**
 * Get log level from environment variable (highest priority) or config.json
 * Priority: LOG_LEVEL env var > config.json > default 'error'
 */
export function getLogLevel(): string {
  // Environment variable takes highest priority (for Docker/.env)
  if (process.env.LOG_LEVEL) {
    return process.env.LOG_LEVEL.toLowerCase().trim();
  }
  // Fall back to config.json
  if (fullConfig.environment?.logging?.level) {
    return fullConfig.environment.logging.level;
  }
  // Default to error
  return "error";
}

// Export function to get current config (always fresh)
export function getCurrentConfig() {
  return {
    ...fullConfig.environment,
    analytics: fullConfig.analytics,
    branding: fullConfig.branding,
    externalLinks: fullConfig.externalLinks,
    email: fullConfig.email,
    frontend: fullConfig.environment.frontend,
    pushNotifications: fullConfig.pushNotifications,
    notificationPreferences: fullConfig.notificationPreferences,
    configExists,
  };
}

// A live binding keeps existing default imports current after setup and settings changes.
let config = getCurrentConfig();
export { config as default };
