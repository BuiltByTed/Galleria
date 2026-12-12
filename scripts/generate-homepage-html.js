#!/usr/bin/env node

/**
 * Generate pre-rendered homepage HTML with all initial data baked in
 * This eliminates network requests and dramatically improves initial page load time
 * 
 * Usage: node scripts/generate-homepage-html.js
 */

import { publicBranding, renderPage } from '../shared/render.js';
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import Database from 'better-sqlite3';
import { writeAtomic, mediaPath, dataDir } from './lib/files.js';
import { albumReader, homepagePhotos, publicGallery } from './lib/public-gallery.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const projectRoot = path.join(__dirname, '..');
const frontendDistDir = path.join(projectRoot, 'frontend', 'dist');
const configPath = path.join(dataDir, 'config.json');
const dbPath = path.join(dataDir, 'gallery.db');
const indexHtmlPath = path.join(frontendDistDir, 'index.html');
const outputPath = path.join(frontendDistDir, 'homepage-prerendered.html');

// ANSI color codes for console output
const colors = {
  reset: '\x1b[0m',
  bright: '\x1b[1m',
  green: '\x1b[32m',
  yellow: '\x1b[33m',
  blue: '\x1b[34m',
  red: '\x1b[31m',
};

function log(message) {
  console.log(`${colors.blue}[Homepage SSR]${colors.reset} ${message}`);
}

function success(message) {
  console.log(`${colors.green}✓${colors.reset} ${message}`);
}

function warn(message) {
  console.warn(`${colors.yellow}⚠${colors.reset} ${message}`);
}

function error(message) {
  console.error(`${colors.red}✗${colors.reset} ${message}`);
}

// A cached homepage.json may predate an album being made private.
function getPublicData(config) {
  const db = new Database(dbPath, { readonly: true });
  try {
    return db.transaction(() => {
      const { albums, folders } = publicGallery(db);
      const readAlbum = albumReader(db);
      const photos = albums.filter(a => a.show_on_homepage === 1)
        .flatMap(album => homepagePhotos(album, readAlbum(album)));
      return {
        albumsData: {
          albums: albums.map(({ name, folder_id }) => ({ name, folder_id, published: true })),
          folders
        },
        homepageData: { photos, shuffle: config.branding?.shuffleHomepage ?? true }
      };
    })();
  } finally {
    db.close();
  }
}

/**
 * Fetch external links from config.json
 */
function getExternalLinks(config) {
  // External links are stored in config.json, not in database
  const externalLinks = (config.externalLinks || []).filter(link => {
    if (typeof link?.url !== 'string' || typeof link.title !== 'string') return false;
    if (/^\/(?![\\/])/.test(link.url)) return true;
    try {
      const url = new URL(link.url);
      return ['http:', 'https:'].includes(url.protocol) && !url.username && !url.password;
    } catch {
      return false;
    }
  }).map(({ title, url }) => ({ title, url }));
  
  if (externalLinks.length > 0) {
    success(`Loaded ${externalLinks.length} external links from config.json`);
  } else {
    log('No external links found in config.json');
  }
  
  return { externalLinks };
}

/**
 * Main function to generate pre-rendered homepage HTML
 */
async function generateHomepageHtml() {
  try {
    const timestamp = new Date().toISOString();
    log('Starting homepage HTML generation...');

    // Check if required files exist
    if (!fs.existsSync(configPath)) {
      error(`Config file not found: ${configPath}`);
      process.exit(1);
    }

    if (!fs.existsSync(dbPath)) {
      error(`Database not found: ${dbPath}`);
      process.exit(1);
    }

    if (!fs.existsSync(indexHtmlPath)) {
      error(`Index HTML template not found: ${indexHtmlPath}`);
      process.exit(1);
    }

    // Read config
    const config = JSON.parse(fs.readFileSync(configPath, 'utf8'));
    
    const { albumsData, homepageData } = getPublicData(config);
    const externalLinksData = getExternalLinks(config);
    success(`Loaded ${albumsData.albums.length} albums, ${albumsData.folders.length} folders`);
    success(`Loaded ${externalLinksData.externalLinks.length} external links`);

    // Load header avatar as base64 for instant display
    let headerAvatarBase64 = null;
    const headerAvatarFilePath = mediaPath('photos', 'avatar-header.webp');
    if (fs.existsSync(headerAvatarFilePath)) {
      try {
        const avatarBuffer = fs.readFileSync(headerAvatarFilePath);
        headerAvatarBase64 = `data:image/webp;base64,${avatarBuffer.toString('base64')}`;
        success(`Loaded header avatar as base64 (${Math.round(headerAvatarBase64.length / 1024)}KB)`);
      } catch (err) {
        warn(`Failed to load header avatar: ${err.message}`);
      }
    }

    // Build initial data object
    const initialData = {
      homepage: homepageData,
      albums: albumsData,
      externalLinks: externalLinksData,
    };

    const template = fs.readFileSync(indexHtmlPath, 'utf8');
    const html = renderPage(template, {
      siteUrl: '__GALLERIA_SITE_ORIGIN__',
      apiUrl: '__GALLERIA_API_ORIGIN__',
      nonce: '__GALLERIA_NONCE__',
      branding: publicBranding(config.branding, headerAvatarBase64),
      analyticsEnabled: config.analytics?.openobserve?.enabled,
      initialData,
      publicGallery: true,
      homepage: homepageData.photos.length > 0,
    }).replace('</head>', () => `  <!-- Pre-rendered at ${timestamp} -->\n  </head>`);

    // Write pre-rendered HTML to disk
    writeAtomic(outputPath, html, 0o644);
    
    const htmlSize = (html.length / 1024).toFixed(2);
    const dataSize = (JSON.stringify(initialData).length / 1024).toFixed(2);
    success(`Generated homepage HTML: ${htmlSize} KB (including ${dataSize} KB of data)`);
    success(`Saved to: ${path.relative(projectRoot, outputPath)}`);

    return true;
  } catch (err) {
    error(`Failed to generate homepage HTML: ${err.message}`);
    console.error(err.stack);
    process.exit(1);
  }
}

// Run the script
generateHomepageHtml()
  .then(() => {
    console.log(`\n${colors.green}${colors.bright}Homepage HTML generation complete!${colors.reset}\n`);
    process.exit(0);
  })
  .catch((err) => {
    error(`Unexpected error: ${err.message}`);
    console.error(err.stack);
    process.exit(1);
  });

