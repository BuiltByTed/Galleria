#!/usr/bin/env node
/** Preserve share links on album rename, including video scope and notification status. */
import path from 'node:path';
import Database from 'better-sqlite3';
import { dataDir } from './lib/files.js';
import { rebuildTable } from './lib/rebuild-table.js';

const db = new Database(path.join(dataDir, 'gallery.db'), { fileMustExist: true });
try {
  rebuildTable(db, 'share_links', definition => {
    const albumKey = db.pragma('foreign_key_list(share_links)').find(key => key.from === 'album' && key.table === 'albums');
    if (albumKey?.on_update === 'CASCADE') return definition;
    if (!albumKey) {
      return definition.replace(/\)(\s*)$/, ', FOREIGN KEY (album) REFERENCES albums(name) ON DELETE CASCADE ON UPDATE CASCADE)$1');
    }
    const changed = definition.replace(
      /(\bREFERENCES\s+["\x60\[]?albums["\x60\]]?\s*\(\s*["\x60\[]?name["\x60\]]?\s*\))([^,]*)/i,
      (_, reference, actions) => reference + ' ON UPDATE CASCADE' +
        actions.replace(/\s+ON\s+UPDATE\s+(?:NO ACTION|SET NULL|SET DEFAULT|RESTRICT)/i, '')
    );
    if (changed === definition) throw new Error('Unrecognized album reference in share_links');
    return changed;
  });
} finally {
  db.close();
}
