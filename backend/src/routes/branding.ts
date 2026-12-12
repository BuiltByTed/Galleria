/**
 * Branding management routes
 * Handles site branding configuration including site name, colors, logo, etc.
 */

import { Router, Request, Response } from "express";
import fs from "fs";
import path from "path";
import { DATA_DIR, reloadConfig } from "../config.js";
import { requireManager } from "../auth/middleware.js";
import { csrfProtection } from "../security.js";
import { error, info } from "../utils/logger.js";
import { generateHomepageHTML } from "./homepage-html.js";
import { generateStaticJSONFiles } from "./static-json.js";
import { invalidateAlbumCache } from "./albums.js";
import { renderAvatar, saveAvatar, uploadAvatar } from "../utils/avatar.js";
import { writeConfig } from "../utils/write-config.js";
import { ConfigInputError, validateBranding } from "../utils/config-update.js";

const router = Router();
router.use(csrfProtection);

const configPath = path.join(DATA_DIR, "config.json");

interface BrandingConfig {
  siteName: string;
  avatarPath: string;
  headerAvatarPath: string;
  avatarCacheBust: number;
  primaryColor: string;
  secondaryColor: string;
  metaDescription: string;
  metaKeywords: string;
  faviconPath: string;
  shuffleHomepage?: boolean;
  photoLicense?: string;
  language?: string;
  enableAnimatedBackground?: boolean;
  headerTheme?: 'light' | 'dark' | 'custom';
  headerBackgroundColor?: string;
  headerTextColor?: string;
  headerOpacity?: number;
  headerBlur?: number;
  headerBorderColor?: string;
  headerBorderOpacity?: number;
  headerDropdownTheme?: 'light' | 'dark';
  photoGridTheme?: 'light' | 'dark';
  customCSS?: string;
  gridColumns0?: number;
  gridColumns600?: number;
  gridColumns900?: number;
  gridColumns1200?: number;
  gridColumns1600?: number;
}

// Get current branding configuration
router.get("/", (req: Request, res: Response) => {
  try {
    // The setup wizard also mounts the public site header before a config exists.
    const config = fs.existsSync(configPath) ? JSON.parse(fs.readFileSync(configPath, "utf8")) : {};
    const branding = config.branding || {};

    // Set defaults if not present
    const brandingConfig: BrandingConfig = {
      siteName: branding.siteName || "Galleria",
      avatarPath: branding.avatarPath || "/photos/avatar.png",
      headerAvatarPath: branding.headerAvatarPath || "/photos/avatar-header.webp",
      avatarCacheBust: branding.avatarCacheBust || 0,
      primaryColor: branding.primaryColor || "#4ade80",
      secondaryColor: branding.secondaryColor || "#22c55e",
      metaDescription: branding.metaDescription || "Galleria",
      metaKeywords: branding.metaKeywords || "photography, portfolio",
      faviconPath: branding.faviconPath || "/favicon.ico",
      shuffleHomepage: branding.shuffleHomepage ?? true,
      photoLicense: branding.photoLicense || "cc-by",
      language: branding.language || "en",
      enableAnimatedBackground: branding.enableAnimatedBackground ?? true,
      headerTheme: branding.headerTheme || "light",
      headerBackgroundColor: branding.headerBackgroundColor || "#e7e7e7",
      headerTextColor: branding.headerTextColor || "#1e1e1e",
      headerOpacity: branding.headerOpacity ?? 1,
      headerBlur: branding.headerBlur ?? 0,
      headerBorderColor: branding.headerBorderColor || "#1e1e1e",
      headerBorderOpacity: branding.headerBorderOpacity ?? 0.2,
      headerDropdownTheme: branding.headerDropdownTheme || "light",
      photoGridTheme: branding.photoGridTheme || "dark",
      customCSS: branding.customCSS || "",
      gridColumns0: branding.gridColumns0,
      gridColumns600: branding.gridColumns600,
      gridColumns900: branding.gridColumns900,
      gridColumns1200: branding.gridColumns1200,
      gridColumns1600: branding.gridColumns1600,
    };

    res.json(brandingConfig);
  } catch (err) {
    error("[Branding] Failed to read branding config:", err);
    res.status(500).json({ error: "Failed to read branding configuration" });
  }
});

// Update branding configuration
router.put("/", requireManager, async (req: Request, res: Response) => {
  try {
    const updates: Partial<BrandingConfig> = req.body;

    validateBranding(updates);

    // Read current config
    const config = JSON.parse(fs.readFileSync(configPath, "utf8"));

    // Initialize branding section if it doesn't exist
    if (!config.branding) {
      config.branding = {};
    }

    // Update branding configuration
    const shuffleChanged = updates.shuffleHomepage !== undefined &&
      updates.shuffleHomepage !== (config.branding.shuffleHomepage ?? true);
    Object.assign(config.branding, updates);

    // Write back to file
    writeConfig(configPath, config);

    // Reload config cache in memory (important for language changes!)
    reloadConfig();
    info("[Branding] Config reloaded after branding update");

    // Send push notification to all admins about branding update
    (async () => {
      try {
        const { sendNotificationToUser } = await import('../push-notifications.js');
        const { translateNotification } = await import('../i18n-backend.js');
        const { getAllUsers } = await import('../database-users.js');
        
        const admins = getAllUsers().filter(u => u.role === 'admin');
        for (const admin of admins) {
          const title = await translateNotification('notifications.backend.brandingUpdatedTitle', {
            updatedBy: (req.user as any).name || (req.user as any).email
          });
          const body = await translateNotification('notifications.backend.brandingUpdatedBody', {
            updatedBy: (req.user as any).name || (req.user as any).email
          });
          
          await sendNotificationToUser(admin.id, {
            title,
            body,
            tag: 'branding-updated',
            requireInteraction: false
          }, 'brandingUpdated');
        }
      } catch (err) {
        error('[Branding] Failed to send branding update notification:', err);
      }
    })();

    // Regenerate homepage HTML if branding changed (affects meta tags and initial data)
    const appRoot = req.app.get('appRoot');
    if (shuffleChanged) {
      const result = await generateStaticJSONFiles(appRoot);
      invalidateAlbumCache();
      if (!result.success) error("[Branding] Could not regenerate homepage data:", result.error);
    }
    generateHomepageHTML(appRoot).then(result => {
      if (result.success) {
        info("[Branding] Homepage HTML regenerated after branding update");
      } else {
        error("[Branding] Failed to regenerate homepage HTML:", result.error);
      }
    }).catch(err => {
      error("[Branding] Error regenerating homepage HTML:", err);
    });

    // frontend/server.js already watches config.json, including atomic replacements.
    res.json({
      success: true,
      message: "Branding configuration updated successfully",
      branding: config.branding,
    });
  } catch (err) {
    if (err instanceof ConfigInputError) {
      res.status(400).json({ error: err.message });
      return;
    }
    error("[Branding] Failed to update branding config:", err);
    res.status(500).json({ error: "Failed to update branding configuration" });
  }
});

router.post("/upload-avatar", requireManager, uploadAvatar, async (req, res) => {
  let files;
  try {
    files = await renderAvatar(req.file!.buffer);
  } catch {
    res.status(400).json({ error: "Failed to process avatar image" });
    return;
  }
  try {
    const config = JSON.parse(fs.readFileSync(configPath, "utf8"));
    const paths = saveAvatar(DATA_DIR, files);
    config.branding = { ...config.branding, ...paths };
    writeConfig(configPath, config);
    reloadConfig();

    void generateHomepageHTML(req.app.get("appRoot")).catch(err =>
      error("[Avatar Upload] Error regenerating homepage HTML:", err)
    );
    res.json({ success: true, ...paths });
  } catch (err) {
    error("[Branding] Failed to upload avatar:", err);
    res.status(500).json({ error: "Failed to upload avatar" });
  }
});

export default router;
