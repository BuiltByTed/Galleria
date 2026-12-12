// SQLite table rebuilds must disable foreign keys *before* BEGIN, otherwise
// dropping the original table cascades to its children. Retain the exact
// live schema including newer columns, indexes and triggers.
export function rebuildTable(db, table, change) {
  if (table !== 'albums' && table !== 'share_links') throw new Error('Unsupported table');
  const original = db.pragma('foreign_keys', { simple: true });
  const legacy = db.pragma('legacy_alter_table', { simple: true });
  db.pragma('foreign_keys = OFF');
  // Triggers on other tables may reference this one during the swap.
  db.pragma('legacy_alter_table = ON');
  try {
    db.transaction(() => {
      const row = db.prepare("SELECT sql FROM sqlite_schema WHERE type='table' AND name=?").get(table);
      if (!row) return;
      const definition = row.sql.slice(row.sql.indexOf('('));
      const modified = change(definition);
      if (modified === definition) return;

      const dependencies = db.prepare(
        "SELECT sql FROM sqlite_schema WHERE tbl_name=? AND type IN ('index','trigger') AND sql IS NOT NULL"
      ).all(table);
      const next = table + '_migrating';
      db.prepare('CREATE TABLE ' + next + ' ' + modified).run();
      db.exec('INSERT INTO ' + next + ' SELECT * FROM ' + table);
      db.exec('DROP TABLE ' + table);
      db.exec('ALTER TABLE ' + next + ' RENAME TO ' + table);
      for (const dependency of dependencies) db.prepare(dependency.sql).run();
      if (db.pragma('foreign_key_check').length) throw new Error('Foreign key violation during ' + table + ' migration');
    }).immediate();
  } finally {
    db.pragma('legacy_alter_table = ' + legacy);
    db.pragma('foreign_keys = ' + original);
  }
}
