#!/usr/bin/env node

import { dataDir } from './lib/files.js';
import { optimizeImage } from './lib/image.js';
import { readFileSync } from 'fs';
import path from 'path';
import sharp from 'sharp';

// Configure sharp for single-image optimization (low concurrency since versions are processed sequentially)
// The parallelism comes from running multiple jobs via MAX_CONCURRENT_JOBS, not from sharp threads
sharp.concurrency(1);

// Parse command line arguments
const args = process.argv.slice(2);

if (args.length < 2) {
  console.error('Usage: ./optimize_new_image.js <album_name> <image_filename>');
  process.exit(1);
}

const albumName = args[0];
const imageFilename = args[1];

// Determine data directory (use DATA_DIR env var or default to 'data')
const configPath = path.join(dataDir, 'config.json');

// Read configuration
const config = JSON.parse(readFileSync(configPath, 'utf8'));
const imageSettings = config.environment?.optimization?.images || {};

const thumbnailQuality = imageSettings.thumbnail?.quality || 60;
const thumbnailMaxDim = imageSettings.thumbnail?.maxDimension || 640;
const modalQuality = imageSettings.modal?.quality || 90;
const modalMaxDim = imageSettings.modal?.maxDimension || 2048;
const downloadQuality = imageSettings.download?.quality || 100;
const downloadMaxDim = imageSettings.download?.maxDimension || 4096;

async function main() {
  console.log('PROGRESS:0:Starting optimization');
  
  try {
    // Process thumbnail first (fastest - gives immediate visual feedback)
    await optimizeImage(albumName, imageFilename, 'thumbnail', thumbnailQuality, thumbnailMaxDim);
    console.log('PROGRESS:33:Thumbnail complete');
    
    // Process download version (slowest - spinner will spin)
    await optimizeImage(albumName, imageFilename, 'download', downloadQuality, downloadMaxDim);
    console.log('PROGRESS:66:Download complete');
    
    // Finally process modal version
    await optimizeImage(albumName, imageFilename, 'modal', modalQuality, modalMaxDim);
    console.log('PROGRESS:100:Modal complete');
    
    console.log(`Successfully optimized: ${albumName}/${imageFilename}`);
  } catch (error) {
    console.error(`ERROR: Failed to optimize ${imageFilename}:`, error.message);
    process.exit(1);
  }
}

main();
