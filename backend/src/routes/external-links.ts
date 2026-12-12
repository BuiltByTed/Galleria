/**
 * External Links Management Routes
 * Allows authenticated admins to manage external links
 */

import { Router, Request, Response } from 'express';
import { DATA_DIR, reloadConfig } from '../config.js';
import fs from 'fs';
import path from 'path';
import { publicLinks, validLinks } from '../utils/external-links.js';
import { writeConfig } from '../utils/write-config.js';
import { requireManager } from '../auth/middleware.js';
import { csrfProtection } from '../security.js';
import { generateHomepageHTML } from './homepage-html.js';
import { error, warn, info } from '../utils/logger.js';

const router = Router();

// Apply CSRF protection to all routes in this router
router.use(csrfProtection);


const configPath = path.join(DATA_DIR, 'config.json');

// GET external links - public endpoint for navigation menu
router.get('/', (req: Request, res: Response) => {
  try {
    const configData = fs.existsSync(configPath) ? JSON.parse(fs.readFileSync(configPath, 'utf8')) : {};
    res.json({ links: publicLinks(configData.externalLinks) });
  } catch (err) {
    error('Failed to read external links:', err);
    res.status(500).json({ error: 'Failed to load external links' });
  }
});

// PUT (update) external links
router.put('/', requireManager, async (req: Request, res: Response): Promise<void> => {
  try {
    if (!validLinks(req.body?.links)) {
      res.status(400).json({ error: 'Provide up to 50 titled links with HTTP(S) URLs or site-relative paths' });
      return;
    }
    const links = publicLinks(req.body.links);

    // Read current config
    const configData = JSON.parse(fs.readFileSync(configPath, 'utf8'));
    
    // Update external links
    configData.externalLinks = links;

    // Write back to config file
    writeConfig(configPath, configData);
    
    // Reload config cache in memory
    reloadConfig();
    info("[ExternalLinks] Config reloaded after external links update");
    
    // Regenerate homepage HTML since external links are in the navigation
    // WAIT for generation to complete before responding to ensure cache is fresh
    const appRoot = req.app.get('appRoot');
    const result = await generateHomepageHTML(appRoot);
    
    if (result.success) {
      info("[ExternalLinks] Homepage HTML regenerated after external links update");
    } else {
      warn("[ExternalLinks] Failed to regenerate homepage HTML:", result.error);
      // Don't fail the request - links are still saved
    }

    res.json({ success: true, links });
  } catch (err) {
    error('Failed to update external links:', err);
    res.status(500).json({ error: 'Failed to save external links' });
  }
});

export default router;

