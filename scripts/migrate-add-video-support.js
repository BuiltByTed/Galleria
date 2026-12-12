#!/usr/bin/env node

/**
 * Migration: Add video support to the database
 * 
 * Changes:
 * - Adds media_type column to image_metadata table (default: 'photo')
 * - Detects existing videos by filename
 * - Allows tracking of both photos and videos in the same table
 */

import { dataDir } from './lib/files.js';
import { join } from 'path';
import { createRequire } from 'module';

const require = createRequire(import.meta.url);

const Database = require('better-sqlite3');

// Determine database path
const DB_PATH = join(dataDir, 'gallery.db');

function runMigration() {
  console.log('Starting video support migration...');
  
  const db = new Database(DB_PATH);
  
  // Enable WAL mode
  db.pragma('journal_mode = WAL');
  db.pragma('synchronous = NORMAL');
  db.pragma('foreign_keys = ON');
  
  try {
    // Check if migration is needed
    const tableInfo = db.prepare("PRAGMA table_info(image_metadata)").all();
    const hasMediaType = tableInfo.some(col => col.name === 'media_type');
    
    if (!tableInfo.length || hasMediaType) {
      console.log('✓ media_type column already exists. Skipping migration.');
      return;
    }
    
    console.log('Adding media_type column to image_metadata table...');
    
    db.transaction(() => {
      db.exec("ALTER TABLE image_metadata ADD COLUMN media_type TEXT NOT NULL DEFAULT 'photo'");
      const videoTypes = ['mp4', 'mov', 'avi', 'mkv', 'webm', 'm4v', 'flv', 'wmv'];
      const condition = videoTypes.map(() => 'lower(filename) LIKE ?').join(' OR ');
      const result = db.prepare("UPDATE image_metadata SET media_type = 'video' WHERE " + condition)
        .run(...videoTypes.map(ext => '%.' + ext));
      console.log('Classified', result.changes, 'existing videos');
    }).immediate();

    // Get count statistics
    const totalCount = db.prepare('SELECT COUNT(*) as count FROM image_metadata').get().count;
    const photoCount = db.prepare("SELECT COUNT(*) as count FROM image_metadata WHERE media_type = 'photo'").get().count;
    const videoCount = db.prepare("SELECT COUNT(*) as count FROM image_metadata WHERE media_type = 'video'").get().count;
    
    console.log('\nCurrent media statistics:');
    console.log(`  Total items: ${totalCount}`);
    console.log(`  Photos: ${photoCount}`);
    console.log(`  Videos: ${videoCount}`);
    
    console.log('\n✅ Migration completed successfully!');
    console.log('ℹ️  The system now supports both photos and videos.');
    
  } catch (error) {
    console.error('❌ Migration failed:', error);
    throw error;
  } finally {
    db.close();
  }
}

// Run migration
runMigration();
