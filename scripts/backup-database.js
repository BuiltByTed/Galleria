#!/usr/bin/env node
/** Usage: node scripts/backup-database.js [backup-directory]. Retains 30 snapshots. */
import fs from 'node:fs';
import path from 'node:path';
import Database from 'better-sqlite3';
import { dataDir } from './lib/files.js';
import { notifyAdmins } from './lib/notifications.js';

const directory = process.argv[2] || path.join(dataDir, 'backups');
const db = new Database(path.join(dataDir, 'gallery.db'), { readonly: true });
fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
const staging = fs.mkdtempSync(path.join(directory, '.backup-'));
const snapshot = path.join(staging, 'gallery.db');
const timestamp = new Date().toISOString().replace(/[:.]/g, '-');
const filename = 'gallery-backup-' + timestamp + '.db';

try {
  // The main DB file alone may not include committed rows still in the WAL.
  await db.backup(snapshot);
  fs.chmodSync(snapshot, 0o600);
  const check = new Database(snapshot, { readonly: true });
  try {
    if (check.pragma('quick_check', { simple: true }) !== 'ok') {
      throw new Error('SQLite snapshot failed verification');
    }
  } finally {
    check.close();
  }
  fs.renameSync(snapshot, path.join(directory, filename));
} finally {
  db.close();
  fs.rmSync(staging, { recursive: true, force: true });
}

const size = (fs.statSync(path.join(directory, filename)).size / (1024 * 1024)).toFixed(2) + ' MB';
console.log('[Backup] Created', filename, size);
const backups = fs.readdirSync(directory, { withFileTypes: true })
  .filter(entry => entry.isFile() && /^gallery-backup-\d{4}-\d\d-\d\dT\d\d-\d\d-\d\d(?:-\d{3}Z)?\.db$/.test(entry.name))
  .map(entry => entry.name).sort().reverse();
for (const old of backups.slice(30)) fs.unlinkSync(path.join(directory, old));
await notifyAdmins('databaseBackupCompleted', 'database-backup', { filename, size });
