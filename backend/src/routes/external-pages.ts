/**
 * Route handler for external pages configuration.
 * This file provides endpoints for retrieving external page links
 * from the main configuration file.
 */

import { Router } from 'express';
import { DATA_DIR } from '../config.js';
import { publicLinks } from '../utils/external-links.js';
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import { error } from '../utils/logger.js';

const router = Router();

// Get the current directory path for ES modules
const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

/**
 * Helper function to read and parse the external links from config.
 * @returns Object containing external links configuration
 */
const getExternalPages = () => {
  try {
    const configPath = path.join(DATA_DIR, 'config.json');
    const defaultsPath = path.join(__dirname, '../../../config/config.defaults.json');
    
    const configFile = fs.existsSync(configPath) ? configPath : defaultsPath;
    const data = fs.readFileSync(configFile, 'utf8');
    const config = JSON.parse(data);
    return { externalLinks: publicLinks(config.externalLinks) };
  } catch (err) {
    error('[ExternalPages] Failed to read external links from config:', err);
    return { externalLinks: [] };
  }
};

// Get external pages configuration
router.get('/api/external-pages', (req, res) => {
  const externalPages = getExternalPages();
  res.json(externalPages);
});

export default router; 