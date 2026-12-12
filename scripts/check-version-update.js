#!/usr/bin/env node
/** Record versions on the same persistent volume used by the backend. */
import fs from 'node:fs';
import path from 'node:path';
import { dataDir, writeAtomic } from './lib/files.js';
import { notifyAdmins } from './lib/notifications.js';

const { version } = JSON.parse(fs.readFileSync(new URL('../package.json', import.meta.url), 'utf8'));
const versionFile = path.join(dataDir, '.last-version');
fs.mkdirSync(dataDir, { recursive: true, mode: 0o700 });
const previous = fs.existsSync(versionFile) ? fs.readFileSync(versionFile, 'utf8').trim() : null;
if (previous !== version) {
  writeAtomic(versionFile, version);
  if (previous) await notifyAdmins('versionUpdate', 'version-update', { version }, true);
}
console.log('[VersionCheck] Current version', version);
