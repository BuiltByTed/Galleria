#!/usr/bin/env node
/** Repair case differences only when exactly one original matches. */
import { renameMedia } from './lib/rename-media.js';

renameMedia((filename, files) => {
  if (files.has(filename)) return filename;
  const matches = [...files].filter(name => name.toLowerCase() === filename.toLowerCase());
  if (matches.length !== 1) throw new Error('Missing or ambiguous original for ' + filename);
  return matches[0];
}, { originalsAlreadyRenamed: true });
