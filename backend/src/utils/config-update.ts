import { createECDH } from "node:crypto";
import { normalizeOrigin } from "../../../shared/deployment.js";
import { openObserveConnection } from "./openobserve.js";
import { SECRET_MASK, restoreSensitiveFields, isSensitiveKey } from "./config-secrets.js";
import { validLinks, publicLinks } from "./external-links.js";

type Section = Record<string, any>;
const isSection = (value: unknown): value is Section =>
  value !== null && typeof value === "object" && !Array.isArray(value);
const inRange = (value: unknown, min: number, max: number): value is number =>
  typeof value === "number" && Number.isInteger(value) && value >= min && value <= max;

export class ConfigInputError extends Error {}

// Clients send individual settings, including nested sections. Arrays replace
// existing arrays. Never recurse into inherited or prototype-related properties.
function merge(current: Section, patch: Section, depth = 0): Section {
  if (depth > 16) throw new ConfigInputError("Configuration is too deeply nested");
  const result = { ...current };
  for (const [key, value] of Object.entries(patch)) {
    if (["__proto__", "prototype", "constructor"].includes(key)) {
      throw new ConfigInputError("Unsupported configuration key");
    }
    if (isSensitiveKey(key) && typeof value !== "string") {
      throw new ConfigInputError("A credential must be a string");
    }
    const existing = current[key];
    if (isSection(existing) && !isSection(value)) {
      throw new ConfigInputError("A configuration section must be an object");
    }
    result[key] = isSection(value) ? merge(isSection(existing) ? existing : {}, value, depth + 1) : value;
  }
  return result;
}

function checkOptimization(settings: Section) {
  if (!isSection(settings) ||
      (settings.concurrency !== undefined && !inRange(settings.concurrency, 1, 256))) {
    throw new ConfigInputError("Invalid optimization concurrency");
  }
  if (settings.images !== undefined) {
    if (!isSection(settings.images)) throw new ConfigInputError("Invalid image settings");
    const ranges: Record<string, [number, number]> = {
      thumbnail: [128, 4096], modal: [512, 8192], download: [1024, 16383],
    };
    for (const [name, [min, max]] of Object.entries(ranges)) {
      const image = settings.images[name];
      if (image !== undefined && (!isSection(image) || !inRange(image.maxDimension, min, max) ||
          !inRange(image.quality, 1, 100))) {
        throw new ConfigInputError(`Invalid image settings for ${name}`);
      }
    }
  }
  const video = settings.video;
  if (video === undefined) return;
  if (!isSection(video) || (video.segmentDuration !== undefined && !inRange(video.segmentDuration, 1, 10)) ||
      (video.hardwareAcceleration !== undefined && typeof video.hardwareAcceleration !== "boolean")) {
    throw new ConfigInputError("Invalid video settings");
  }
  if (video.resolutions === undefined) return;
  if (!isSection(video.resolutions) || !Object.values(video.resolutions).some(item => item?.enabled === true)) {
    throw new ConfigInputError("Enable at least one resolution");
  }
  for (const [name, item] of Object.entries(video.resolutions)) {
    if (!isSection(item) || ![240, 360, 720, 1080].includes(item.height) || name !== `${item.height}p` ||
        typeof item.enabled !== "boolean" ||
        typeof item.videoBitrate !== "string" || !/^[1-9]\d{0,5}k$/i.test(item.videoBitrate) ||
        typeof item.audioBitrate !== "string" || !/^[1-9]\d{0,2}k$/i.test(item.audioBitrate)) {
      throw new ConfigInputError("Invalid video resolution or bitrate");
    }
  }
}

function checkPushSettings(current: Section | undefined, push: Section) {
  if (!isSection(push)) throw new ConfigInputError("Invalid push settings");
  const { vapidPrivateKey, vapidPublicKey, vapidSubject } = push;
  // Compare after mask restoration so ordinary edits do not require re-entry.
  if (vapidPrivateKey !== current?.vapidPrivateKey || vapidPublicKey !== current?.vapidPublicKey) {
    try {
      const key = Buffer.from(vapidPrivateKey, "base64url");
      const curve = createECDH("prime256v1");
      curve.setPrivateKey(key);
      if (key.length !== 32 || key.toString("base64url") !== vapidPrivateKey ||
          curve.getPublicKey().toString("base64url") !== vapidPublicKey) {
        throw new Error();
      }
    } catch {
      throw new ConfigInputError("The VAPID private and public keys must form a valid pair");
    }
  }
  if (vapidSubject !== current?.vapidSubject) {
    const url = typeof vapidSubject === "string" && URL.canParse(vapidSubject) ? new URL(vapidSubject) : null;
    const validEmail = url?.protocol === "mailto:" && /^mailto:[^\s@,;?<>#]+@[^\s@,;?<>#]+$/.test(vapidSubject);
    const validSite = url?.protocol === "https:" && /^https:\/\//.test(vapidSubject) && !url.username && !url.password;
    if (!validEmail && !validSite) throw new ConfigInputError("The VAPID contact must be a mailto: or HTTPS URL");
  }
}

function requireNewSecret(previous: unknown, next: unknown, secret: unknown, replacement: unknown) {
  if (previous !== next && secret && (typeof replacement !== "string" || replacement === SECRET_MASK)) {
    throw new ConfigInputError("Re-enter or clear the password before changing the destination");
  }
}

export function updatedConfiguration(current: Section, patch: unknown, overrides = process.env): Section {
  if (!isSection(patch)) throw new ConfigInputError("Invalid configuration data");
  if (patch.branding !== undefined) validateBranding(patch.branding);
  const result = merge(current, patch);
  restoreSensitiveFields(result, current);
  if (patch.pushNotifications !== undefined) checkPushSettings(current.pushNotifications, result.pushNotifications);
  const env = result.environment;
  const previous = current.environment;
  const secret = env?.auth?.sessionSecret;
  if (secret !== previous?.auth?.sessionSecret &&
      (typeof secret !== "string" || secret.trim().length < 32 ||
        secret.trim() === "CHANGE_ME_IN_PRODUCTION_OR_SETUP_WILL_GENERATE_ONE")) {
    throw new ConfigInputError("A strong session secret of at least 32 characters is required");
  }
  if (patch.environment?.optimization !== undefined) checkOptimization(env.optimization);
  if (patch.environment) {
    if (![env.frontend, env.backend, env.security, env.auth].every(isSection) ||
        !inRange(env.frontend.port, 1, 65535) || !inRange(env.backend.port, 1, 65535) ||
        typeof env.frontend.apiUrl !== "string" ||
        (env.frontend.siteUrl !== undefined && typeof env.frontend.siteUrl !== "string") ||
        !inRange(env.security.rateLimitWindowMs, 1, 2_147_483_647) ||
        !inRange(env.security.rateLimitMaxRequests, 1, Number.MAX_SAFE_INTEGER) ||
        !Array.isArray(env.backend.allowedOrigins) || !Array.isArray(env.security.allowedHosts) ||
        !Array.isArray(env.auth.authorizedEmails) ||
        ![...env.auth.authorizedEmails, ...env.security.allowedHosts].every(v => typeof v === "string")) {
      throw new ConfigInputError("Invalid environment settings");
    }
    try {
      normalizeOrigin(env.frontend.apiUrl);
      normalizeOrigin(env.frontend.siteUrl);
      if (env.backend.allowedOrigins.some((origin: unknown) => !normalizeOrigin(origin))) throw new Error();
    } catch {
      throw new ConfigInputError("Invalid site or API origin");
    }
    const google = env.auth.google;
    const clientSecret = overrides.GOOGLE_CLIENT_SECRET || google?.clientSecret;
    if (google?.enabled && (typeof google.clientId !== "string" || !google.clientId.trim() ||
        typeof clientSecret !== "string" || !clientSecret.trim() ||
        clientSecret === SECRET_MASK || !env.auth.authorizedEmails.some((address: string) => address.trim()))) {
      throw new ConfigInputError("Google sign-in requires credentials and an authorized email");
    }
  }
  if (patch.externalLinks !== undefined) {
    if (!validLinks(patch.externalLinks)) throw new ConfigInputError("Invalid external links");
    result.externalLinks = publicLinks(patch.externalLinks);
  }
  if (patch.email !== undefined && !isSection(result.email)) {
    throw new ConfigInputError("Invalid email settings");
  }
  if (result.email?.enabled && patch.email !== undefined) {
    const { smtp, from } = result.email;
    if (!isSection(smtp) || typeof smtp.host !== "string" || !smtp.host.trim() ||
        !inRange(smtp.port, 1, 65535) || typeof smtp.secure !== "boolean" ||
        typeof from?.address !== "string" || !/^[^\s@,;<>]+@[^\s@,;<>]+$/.test(from.address)) {
      throw new ConfigInputError("Valid SMTP server settings and a sender email are required");
    }
  }
  const smtp = current.email?.smtp;
  requireNewSecret(smtp?.host, result.email?.smtp?.host, smtp?.auth?.pass, patch.email?.smtp?.auth?.pass);
  if (patch.analytics?.openobserve !== undefined) {
    const settings = result.analytics?.openobserve;
    if (!isSection(settings) || (settings.enabled !== undefined && typeof settings.enabled !== "boolean")) {
      throw new ConfigInputError("Invalid analytics settings");
    }
    if (settings.enabled && !openObserveConnection({
      ...settings,
      username: overrides.ANALYTICS_USERNAME || settings.username,
      password: overrides.ANALYTICS_PASSWORD || settings.password,
      serviceToken: overrides.ANALYTICS_SERVICE_TOKEN || settings.serviceToken,
    })) {
      throw new ConfigInputError("OpenObserve needs a valid endpoint, organization, stream and credentials");
    }
  }
  const analytics = current.analytics?.openobserve;
  if ((overrides.ANALYTICS_PASSWORD || overrides.ANALYTICS_SERVICE_TOKEN) &&
      analytics?.endpoint !== result.analytics?.openobserve?.endpoint) {
    throw new ConfigInputError("The analytics destination is managed by the server while environment credentials are set");
  }
  for (const key of ["password", "serviceToken"]) {
    requireNewSecret(analytics?.endpoint, result.analytics?.openobserve?.endpoint, analytics?.[key], patch.analytics?.openobserve?.[key]);
  }
  return result;
}

export function validateBranding(updates: unknown) {
  if (!isSection(updates)) throw new ConfigInputError("Invalid branding settings");
  for (const [field, value] of Object.entries(updates)) {
    let valid = false;
    switch (field) {
      case "shuffleHomepage":
      case "enableAnimatedBackground":
        valid = typeof value === "boolean";
        break;
      case "avatarCacheBust":
        valid = inRange(value, 0, Number.MAX_SAFE_INTEGER);
        break;
      case "headerOpacity":
      case "headerBorderOpacity":
        valid = typeof value === "number" && value >= 0 && value <= 1;
        break;
      case "headerBlur":
        // Older configuration files stored a boolean instead of a pixel count.
        if (typeof value === "boolean") updates.headerBlur = value ? 10 : 0;
        valid = typeof value === "boolean" || (typeof value === "number" && value >= 0 && value <= 20);
        break;
      case "gridColumns0":
      case "gridColumns600":
      case "gridColumns900":
      case "gridColumns1200":
      case "gridColumns1600":
        valid = inRange(value, 1, 8);
        break;
      case "headerTheme":
      case "headerDropdownTheme":
      case "photoGridTheme":
        valid = value === "light" || value === "dark" || (field === "headerTheme" && value === "custom");
        break;
      case "primaryColor":
      case "secondaryColor":
      case "headerBackgroundColor":
      case "headerBorderColor":
      case "headerTextColor":
        valid = typeof value === "string" && /^#[0-9a-f]{6}$/i.test(value);
        break;
      case "siteName":
        valid = typeof value === "string" && !!value.trim() && value.length <= 500;
        break;
      case "language":
        valid = typeof value === "string" && /^[a-z]{2,3}(-[a-z]{2,4})?$/i.test(value);
        break;
      case "avatarPath":
      case "headerAvatarPath":
      case "faviconPath":
        valid = typeof value === "string" && /^\/(?!\/)/.test(value) &&
          !/[\\\u0000-\u001f\u007f]/.test(value) && value.length <= 500;
        break;
      case "customCSS":
        valid = typeof value === "string" && value.length <= 50_000 && !/<\/style/i.test(value);
        break;
      case "metaDescription":
      case "metaKeywords":
      case "photoLicense":
        valid = typeof value === "string" && value.length <= 500;
        break;
    }
    if (!valid) throw new ConfigInputError(`Invalid branding field: ${field}`);
  }
}
