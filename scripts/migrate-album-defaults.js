#!/usr/bin/env node
/** Change legacy publishing defaults without modifying existing album choices. */
import path from 'node:path';
import Database from 'better-sqlite3';
import { dataDir } from './lib/files.js';
import { rebuildTable } from './lib/rebuild-table.js';

const db = new Database(path.join(dataDir, 'gallery.db'), { fileMustExist: true });
try {
  rebuildTable(db, 'albums', definition => definition.replace(
    /(\b(?:published|show_on_homepage)\b[^,]*?\bDEFAULT\s+)(?:1\b|true\b|'1')/gi,
    (_, clause) => clause + '0'
  ));
} finally {
  db.close();
}
