#!/usr/bin/env node
import { renameMedia } from './lib/rename-media.js';

renameMedia(filename => filename.replace(/ {2,}/g, ' ').trim());
