#!/usr/bin/env node
/** Monitor free space on the gallery volume. Run periodically via cron. */
import { statfsSync } from 'node:fs';
import { dataDir } from './lib/files.js';
import { notifyAdmins } from './lib/notifications.js';

const { bavail, blocks, bsize } = statfsSync(dataDir);
if (!blocks) throw new Error('Gallery volume size is unavailable');
const availablePercent = Math.floor(100 * bavail / blocks);
const available = (bavail * bsize / 1024 ** 3).toFixed(2) + ' GiB';
console.log('[DiskCheck] Gallery storage remaining', availablePercent + '%', available);
if (availablePercent <= 10) {
  await notifyAdmins('lowDiskSpace', 'low-disk-space', { availablePercent, available }, true);
}
