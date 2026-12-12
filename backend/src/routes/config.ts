/**
 * Configuration Management Routes
 * Provides endpoints for reading and updating configuration
 */

import express from "express";
import { streamLogs } from "../utils/log-stream.js";
import { publicApiUrl } from "../../../shared/deployment.js";
import fs from "fs";
import path from "path";
import { csrfProtection } from "../security.js";
import { requireAdmin } from "../auth/middleware.js";
import { error, warn, info, initLogger } from '../utils/logger.js';
import { sendNotificationToUser } from '../push-notifications.js';
import { translateNotification } from '../i18n-backend.js';
import { getAllUsers } from '../database-users.js';
import { DATA_DIR, reloadConfig, getLogLevel } from "../config.js";
import { sendTestEmail } from "../email.js";
import {
  maskSensitiveFields,
  SECRET_MASK,
} from "../utils/config-secrets.js";

import { ConfigInputError, updatedConfiguration } from "../utils/config-update.js";
import { writeConfig } from "../utils/write-config.js";

const router = express.Router();

/**
 * Helper to send push notification to all admin users
 */
async function notifyAllAdmins(title: string, body: string, tag: string, notificationType?: any, variables?: Record<string, any>): Promise<void> {
  try {
    const admins = getAllUsers().filter(u => u.role === 'admin');
    
    for (const admin of admins) {
      const translatedTitle = await translateNotification(title, variables);
      const translatedBody = await translateNotification(body, variables);
      
      await sendNotificationToUser(admin.id, {
        title: translatedTitle,
        body: translatedBody,
        icon: '/icon-192.png',
        badge: '/icon-192.png',
        tag,
        requireInteraction: false
      }, notificationType);
    }
  } catch (err) {
    error('[Config] Failed to send admin notification:', err);
  }
}

const CONFIG_PATH = path.join(DATA_DIR, "config.json");
const LOGS_DIR = path.join(DATA_DIR, "logs");

/**
 * GET /api/config/runtime
 * Get runtime configuration for frontend (public endpoint for OOBE support)
 * Returns API URL auto-detected from request headers when config doesn't exist
 */
router.get("/runtime", (req, res) => {
  try {
    const configExists = fs.existsSync(CONFIG_PATH);
    const environment = configExists ? JSON.parse(fs.readFileSync(CONFIG_PATH, "utf8")).environment : {};
    res.json({ apiUrl: publicApiUrl(environment), configExists });
  } catch (err) {
    error("[Config] Failed to read runtime config:", err);
    res.status(500).json({ error: "Failed to read runtime configuration" });
  }
});

// Apply CSRF protection to all other routes
router.use(csrfProtection);

/**
 * GET /api/config
 * Admin only. Sensitive secrets are masked (not returned in cleartext).
 */
router.get("/", requireAdmin, (req, res) => {
  try {
    const configData = fs.readFileSync(CONFIG_PATH, "utf8");
    const config = JSON.parse(configData);

    res.setHeader("Cache-Control", "private, no-store");
    res.json(maskSensitiveFields(config));
  } catch (err) {
    error("[Config] Failed to read config:", err);
    res.status(500).json({ error: "Failed to read configuration" });
  }
});

/**
 * POST /api/config/validate-openai-key
 * Validate OpenAI API key
 */
router.post(
  "/validate-openai-key",
  requireAdmin,
  express.json(),
  async (req, res) => {
    try {
      const apiKey = req.body?.apiKey;

      if (typeof apiKey !== "string") {
        res.status(400).json({ valid: false });
        return;
      }
      if (!apiKey.trim()) {
        res.json({ valid: true }); // Clearing a key needs no remote validation.
        return;
      }
      const key = apiKey === SECRET_MASK
        ? JSON.parse(fs.readFileSync(CONFIG_PATH, "utf8")).openai?.apiKey
        : apiKey.trim();
      if (!key || key === SECRET_MASK) {
        res.json({ valid: false });
        return;
      }

      // The provider may echo parts of a submitted key in its error body.
      // Keep both the key and the provider's body out of application logs.
      const response = await fetch("https://api.openai.com/v1/models", {
        headers: { Authorization: `Bearer ${key}` },
        redirect: "error",
        signal: AbortSignal.timeout(10000),
      });
      await response.body?.cancel();
      res.json({ valid: response.ok });
    } catch {
      warn("[OpenAI Validation] Provider request failed");
      res.json({ valid: false });
    }
  }
);

/**
 * PUT /api/config
 * Update configuration
 */
router.put("/", requireAdmin, express.json(), async (req, res) => {
  try {
    const currentConfig = JSON.parse(fs.readFileSync(CONFIG_PATH, "utf8"));
    const updatedConfig = updatedConfiguration(currentConfig, req.body);
    if (req.body?.environment?.auth) {
      const auth = updatedConfig.environment.auth;
      const allowed = new Set(auth.authorizedEmails.map((email: string) => email.trim().toLowerCase()));
      const adminCanSignIn = getAllUsers().some(user => user.status === "active" && user.role === "admin" &&
        (user.password_hash || user.passkeys?.length || (auth.google?.enabled === true && allowed.has(user.email.toLowerCase()))));
      if (!adminCanSignIn) {
        throw new ConfigInputError("Keep a sign-in method available for at least one administrator");
      }
    }
    writeConfig(CONFIG_PATH, updatedConfig);
    if (!reloadConfig().success) throw new Error("Could not reload configuration");
    initLogger(getLogLevel());

    // Detect which settings changed for specific notifications
    const smtpChanged = JSON.stringify(currentConfig.email) !== JSON.stringify(updatedConfig.email);
    const brandingChanged = JSON.stringify(currentConfig.branding) !== JSON.stringify(updatedConfig.branding);

    if (smtpChanged) {
      await notifyAllAdmins(
        'notifications.backend.smtpSettingsChangedTitle',
        'notifications.backend.smtpSettingsChangedBody',
        'smtp-settings-changed',
        'smtpSettingsChanged',
        {
          updatedBy: (req.user as any).name || (req.user as any).email
        }
      ).catch(err => error('[Config] Failed to send SMTP change notification:', err));
    }

    if (brandingChanged) {
      await notifyAllAdmins(
        'notifications.backend.brandingUpdatedTitle',
        'notifications.backend.brandingUpdatedBody',
        'branding-updated',
        'brandingUpdated',
        {
          updatedBy: (req.user as any).name || (req.user as any).email
        }
      ).catch(err => error('[Config] Failed to send branding change notification:', err));
    }

    // General config update notification if nothing specific matched
    if (!smtpChanged && !brandingChanged) {
      // Push messages can appear on a locked screen. Describe the affected
      // sections only and never include credentials, endpoints or other values.
      const sectionNames: Record<string, string> = {
        environment: "Environment",
        pushNotifications: "Push notifications",
        openai: "OpenAI",
        ai: "AI titles",
        analytics: "Analytics",
        externalLinks: "Links",
        notificationPreferences: "Notification preferences",
      };
      const settingsDescription = Object.entries(sectionNames)
        .filter(([key]) => JSON.stringify(currentConfig[key]) !== JSON.stringify(updatedConfig[key]))
        .map(([, label]) => label)
        .join(", ") || "system configuration";

      await notifyAllAdmins(
        'notifications.backend.configUpdatedTitle',
        'notifications.backend.configUpdatedBody',
        'config-updated',
        'configUpdated',
        {
          updatedBy: (req.user as any).name || (req.user as any).email,
          settings: settingsDescription
        }
      ).catch(err => error('[Config] Failed to send config update notification:', err));
    }

    res.json({
      success: true,
      message: "Configuration updated successfully",
    });
  } catch (err) {
    if (err instanceof ConfigInputError) {
      res.status(400).json({ error: err.message });
      return;
    }
    error("[Config] Failed to update config:", err);
    res.status(500).json({ error: "Failed to update configuration" });
  }
});

/**
 * POST /api/config/test-email
 * Send a test email to verify SMTP configuration
 */
router.post(
  "/test-email",
  requireAdmin,
  express.json(),
  async (req, res) => {
    try {
      const email = req.body?.email;

      if (typeof email !== "string" || email.length > 254 || !/^[^\s@,;<>]+@[^\s@,;<>]+\.[^\s@,;<>]+$/.test(email)) {
        res.status(400).json({ error: "Valid email address is required" });
        return;
      }

      info("[Test Email] Sending test email");

      // Reload config from disk to get latest language setting
      const { reloadConfig, getCurrentConfig } = await import('../config.js');
      reloadConfig();
      const currentConfig = getCurrentConfig();
      const siteLanguage = (currentConfig as any).branding?.language || 'en';
      info(`[Test Email] Using site language: ${siteLanguage}`);

      const success = await sendTestEmail(email, siteLanguage);

      if (success) {
        res.json({
          success: true,
          message: `Test email sent successfully to ${email}`,
        });
      } else {
        res.status(500).json({
          error: "Failed to send test email. Please check your SMTP configuration.",
        });
      }
    } catch (err) {
      error("[Test Email] Error:", err);
      res.status(500).json({ error: "Failed to send test email" });
    }
  }
);

// Stream only the tail of each log. Each viewer has an independent cursor.
router.get("/logs/stream", requireAdmin, (_req, res) => streamLogs(LOGS_DIR, res));

export default router;
