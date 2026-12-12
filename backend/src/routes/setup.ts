/** First-run setup for an empty Galleria installation. */
import { Router, type RequestHandler } from "express";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import crypto from "node:crypto";
import { pipeline } from "node:stream/promises";
import { createGunzip } from "node:zlib";
import { publicApiUrl, publicSiteUrl, requestOrigin, normalizeOrigin } from "../../../shared/deployment.js";
import { DATA_DIR, DB_PATH, OPTIMIZED_DIR, PHOTOS_DIR, getConfigExists, reloadConfig } from "../config.js";
import { getDatabase } from "../database.js";
import { createUser } from "../database-users.js";
import { error, warn, info } from "../utils/logger.js";
import { sendInstallationEvent } from "../utils/installation-analytics.js";
import { renderAvatar, saveAvatar, uploadAvatar } from "../utils/avatar.js";
import { writeConfig } from "../utils/write-config.js";

const router = Router();
const configPath = path.join(DATA_DIR, "config.json");
const defaultsDir = fileURLToPath(new URL("../../../config/", import.meta.url));
let initializing = false;

// Branding is editable. Neither changing the site name nor losing a file
// should ever make an occupied gallery available for first-admin setup.
function setupLocked(): boolean {
  return getConfigExists() || fs.existsSync(configPath) ||
    !!getDatabase().prepare("SELECT 1 FROM users LIMIT 1").get();
}

const rejectIfSetupComplete: RequestHandler = (_req, res, next) => {
  if (initializing || setupLocked()) {
    res.status(409).json({ error: "Setup is already complete or in progress" });
    return;
  }
  next();
};

/** Download the optional DB-IP database without leaving a partial file on failure. */
async function downloadGeoIPDatabase(): Promise<void> {
  const dbPath = path.join(DATA_DIR, "GeoLite2-City.mmdb");
  if (fs.existsSync(dbPath)) return;
  const temporary = `${dbPath}.${crypto.randomUUID()}.tmp`;
  try {
    const month = new Date().toISOString().slice(0, 7);
    const signal = AbortSignal.timeout(120_000);
    const response = await fetch(`https://download.db-ip.com/free/dbip-city-lite-${month}.mmdb.gz`, { signal });
    if (!response.ok || !response.body || !response.url.startsWith("https://")) {
      await response.body?.cancel();
      throw new Error("GeoIP database download failed");
    }
    await pipeline(
      response.body,
      createGunzip(),
      fs.createWriteStream(temporary, { flags: "wx" }),
      { signal }
    );
    await fs.promises.rename(temporary, dbPath);
    info("[Setup] GeoIP database downloaded");
  } finally {
    await fs.promises.rm(temporary, { force: true });
  }
}

router.get("/status", (_req, res) => {
  res.setHeader("Cache-Control", "no-store");
  try {
    const setupComplete = setupLocked();
    if (!setupComplete) {
      void sendInstallationEvent("installation_started").catch(err =>
        warn("[Setup] Failed to send installation_started event:", err)
      );
    }

    const photosDirExists = fs.existsSync(PHOTOS_DIR);
    res.json({
      setupComplete,
      checks: {
        configExists: fs.existsSync(configPath),
        databaseExists: fs.existsSync(DB_PATH),
        photosDirExists,
        optimizedDirExists: fs.existsSync(OPTIMIZED_DIR),
        hasPhotos: photosDirExists && fs.readdirSync(PHOTOS_DIR, { withFileTypes: true }).some(entry => entry.isDirectory()),
        isConfigured: getConfigExists(),
      },
    });
  } catch (err) {
    error("[Setup] Status check failed:", err);
    res.status(500).json({ error: "Failed to check setup status" });
  }
});

router.post("/initialize", rejectIfSetupComplete, async (req, res) => {
  initializing = true;
  try {
    const {
      siteName, authorizedEmail, adminUsername, authMethod, adminName, adminPassword,
      googleClientId, googleClientSecret, metaDescription, language, primaryColor, secondaryColor,
    } = req.body ?? {};

    if (typeof siteName !== "string" || !siteName.trim() || siteName.length > 200 ||
        !["password", "google"].includes(authMethod)) {
      res.status(400).json({ error: "Site name and a supported authentication method are required" });
      return;
    }
    if ((metaDescription !== undefined && (typeof metaDescription !== "string" || metaDescription.length > 500)) ||
        (language !== undefined && (typeof language !== "string" || !/^[a-z]{2,3}(-[a-z]{2,4})?$/i.test(language))) ||
        [primaryColor, secondaryColor].some(color => color !== undefined &&
          (typeof color !== "string" || !/^#[0-9a-f]{6}$/i.test(color)))) {
      res.status(400).json({ error: "Invalid site description, language, or theme color" });
      return;
    }

    // Legacy password setup used authorizedEmail instead of a local username.
    const identifier = authMethod === "password" ? adminUsername ?? authorizedEmail : authorizedEmail;
    const login = typeof identifier === "string" ? identifier.trim() : "";
    const validEmail = login.length <= 254 && /^[^\s@,;<>]+@[^\s@,;<>]+\.[^\s@,;<>]+$/.test(login);
    if (authMethod === "password") {
      if (adminUsername !== undefined ? !/^[A-Za-z0-9][A-Za-z0-9_.-]{2,63}$/.test(login) : !validEmail) {
        res.status(400).json({ error: "Username must be 3–64 characters: letters, numbers, dots, underscores or hyphens" });
        return;
      }
      if (typeof adminName !== "string" || !adminName.trim() || adminName.length > 200 ||
          typeof adminPassword !== "string" || adminPassword.length < 8 || Buffer.byteLength(adminPassword) > 72) {
        res.status(400).json({ error: "Name and a password of at least 8 characters (at most 72 bytes) are required" });
        return;
      }
    } else if (!validEmail || typeof googleClientId !== "string" || !googleClientId.trim() ||
               typeof googleClientSecret !== "string" || !googleClientSecret.trim()) {
      res.status(400).json({ error: "A valid email, Google Client ID and Secret are required for Google authentication" });
      return;
    }

    // A blank API URL uses the current browser origin. Explicit legacy
    // variables still select a separate backend.
    const frontendUrl = publicSiteUrl({}, process.env, normalizeOrigin(req.get("origin")) || requestOrigin(req));
    const config = JSON.parse(fs.readFileSync(path.join(defaultsDir, "config.defaults.json"), "utf8"));
    const { environment, branding } = config;
    environment.frontend.apiUrl = publicApiUrl();
    environment.frontend.siteUrl = frontendUrl;
    environment.backend.allowedOrigins = [frontendUrl];
    environment.security.allowedHosts = [new URL(frontendUrl).host];
    environment.auth.sessionSecret = crypto.randomBytes(32).toString("hex");
    environment.auth.authorizedEmails = authMethod === "google" ? [login] : [];
    environment.auth.google = authMethod === "google"
      ? { enabled: true, clientId: googleClientId.trim(), clientSecret: googleClientSecret.trim() }
      : { enabled: false, clientId: "", clientSecret: "" };

    branding.siteName = siteName.trim();
    branding.metaDescription = metaDescription?.trim() || `Photography portfolio by ${branding.siteName}`;
    branding.metaKeywords = `photography, portfolio, ${branding.siteName.toLowerCase()}`;
    branding.language = language || "en";
    if (primaryColor) branding.primaryColor = primaryColor;
    if (secondaryColor) branding.secondaryColor = secondaryColor;

    fs.mkdirSync(PHOTOS_DIR, { recursive: true });
    fs.mkdirSync(OPTIMIZED_DIR, { recursive: true });
    const defaultIcon = path.join(defaultsDir, "icons", "icon-512.png");
    if (!fs.existsSync(path.join(PHOTOS_DIR, "avatar.png")) && fs.existsSync(defaultIcon)) {
      try {
        const files = await renderAvatar(defaultIcon);
        if (!setupLocked()) Object.assign(branding, saveAvatar(DATA_DIR, files));
      } catch (err) {
        warn("[Setup] Could not create default avatar:", err);
      }
    }

    // Serialize first-admin creation across workers sharing SQLite. If the
    // config cannot be published, roll back the account so setup can retry.
    const initialize = getDatabase().transaction(() => {
      if (setupLocked()) return false;
      createUser({
        email: login,
        password: authMethod === "password" ? adminPassword : undefined,
        name: authMethod === "password" ? adminName.trim() : undefined,
        auth_methods: [authMethod === "password" ? "credentials" : "google"],
        email_verified: authMethod === "google",
        role: "admin",
      });
      writeConfig(configPath, config);
      return true;
    });
    if (!initialize.immediate()) {
      res.status(409).json({ error: "Setup is already complete" });
      return;
    }
    if (!reloadConfig().success) throw new Error("Could not reload configuration");
    req.app.emit("setupComplete");

    void downloadGeoIPDatabase().catch(err => warn("[Setup] Optional GeoIP download failed:", err));
    void sendInstallationEvent("setup_complete").catch(err =>
      warn("[Setup] Failed to send setup_complete event:", err)
    );

    // The session secret and Google strategy both read live configuration.
    res.json({ success: true, message: "Configuration initialized successfully", requiresRestart: false });
  } catch (err) {
    error("[Setup] Initialization failed:", err);
    res.status(500).json({ error: "Failed to initialize configuration" });
  } finally {
    initializing = false;
  }
});

router.post("/upload-avatar", rejectIfSetupComplete, uploadAvatar, async (req, res) => {
  let files;
  try {
    files = await renderAvatar(req.file!.buffer);
  } catch {
    res.status(400).json({ error: "Failed to process avatar image" });
    return;
  }
  // Setup may have finished while a multipart body was being received.
  if (initializing || setupLocked()) {
    res.status(409).json({ error: "Setup is already complete or in progress" });
    return;
  }
  try {
    const paths = saveAvatar(DATA_DIR, files);
    res.json({ success: true, ...paths });
  } catch (err) {
    error("[Setup] Avatar upload failed:", err);
    res.status(500).json({ error: "Failed to upload avatar" });
  }
});

export default router;
