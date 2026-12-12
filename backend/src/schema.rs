//! Galleria's on-disk format predates a versioned migration log. Each change
//! checks the live schema so partially upgraded installations can resume.
use crate::{ApiError, ApiResult, safe_path};
use regex::Regex;
use rusqlite::{Connection, OptionalExtension, TransactionBehavior};
use std::{fs, path::Path, time::Duration};

mod branding;
pub use branding::reset_colors;

#[cfg(test)]
mod tests;

pub fn initialize(db: &mut Connection, data: &Path) -> ApiResult<()> {
    db.busy_timeout(Duration::from_secs(5))?;
    db.execute_batch("PRAGMA journal_mode = WAL; PRAGMA synchronous = NORMAL;")?;
    let legacy: bool = db.pragma_query_value(None, "legacy_alter_table", |row| row.get(0))?;

    // A DROP during a table swap must not cascade to child tables. SQLite
    // only honors foreign_keys outside transactions. Restore it on errors too.
    db.execute_batch("PRAGMA legacy_alter_table = ON; PRAGMA foreign_keys = OFF;")?;
    let migrated = migrate(db, data);
    db.pragma_update(None, "foreign_keys", true)?;
    db.pragma_update(None, "legacy_alter_table", legacy)?;
    migrated
}

fn migrate(db: &mut Connection, data: &Path) -> ApiResult<()> {
    let tx = db.transaction_with_behavior(TransactionBehavior::Immediate)?;
    tx.execute_batch(include_str!("schema/tables.sql"))?;
    upgrade_columns(&tx)?;
    upgrade_defaults(&tx)?;
    upgrade_share_links(&tx)?;
    tx.execute_batch(include_str!("schema/indexes.sql"))?;
    tx.execute(
        "DELETE FROM mfa_attempts WHERE created_at <= datetime('now', '-1 day')",
        [],
    )?;
    import_milestones(&tx, data)?;

    if tx.prepare("PRAGMA foreign_key_check")?.exists([])? {
        return Err(ApiError::internal(
            "Foreign key violation during gallery migration",
        ));
    }

    // Keep other application instances out while migrating files. These
    // updates are independently atomic and safe to repeat after interruption.
    branding::migrate(data)?;
    tx.commit()?;
    Ok(())
}

fn add_column(db: &Connection, table: &str, column: &str, definition: &str) -> ApiResult<bool> {
    if db
        .prepare("SELECT 1 FROM pragma_table_info(?1) WHERE name = ?2 COLLATE NOCASE")?
        .exists([table, column])?
    {
        return Ok(false);
    }
    // All identifiers and definitions come from the constants below.
    db.execute(
        &format!("ALTER TABLE {table} ADD COLUMN {column} {definition}"),
        [],
    )?;
    Ok(true)
}

fn upgrade_columns(db: &Connection) -> ApiResult<()> {
    for (table, name, definition) in [
        ("users", "is_active", "INTEGER NOT NULL DEFAULT 1"),
        ("mfa_attempts", "totp_step", "INTEGER"),
        ("album_folders", "sort_order", "INTEGER"),
        ("albums", "sort_order", "INTEGER"),
        ("albums", "downloads_enabled", "BOOLEAN NOT NULL DEFAULT 1"),
        ("albums", "show_on_homepage", "BOOLEAN NOT NULL DEFAULT 0"),
        (
            "albums",
            "folder_id",
            "INTEGER REFERENCES album_folders(id) ON DELETE SET NULL",
        ),
        ("image_metadata", "sort_order", "INTEGER"),
        (
            "share_links",
            "video_id",
            "INTEGER REFERENCES image_metadata(id) ON DELETE CASCADE",
        ),
    ] {
        add_column(db, table, name, definition)?;
    }
    if add_column(
        db,
        "image_metadata",
        "media_type",
        "TEXT NOT NULL DEFAULT 'photo'",
    )? {
        db.execute(
            "UPDATE image_metadata SET media_type = 'video' WHERE
             lower(substr(filename, -4)) IN ('.mp4','.mov','.avi','.mkv','.m4v','.flv','.wmv')
             OR lower(substr(filename, -5)) = '.webm'",
            [],
        )?;
    }
    if add_column(db, "share_links", "notified", "INTEGER DEFAULT 0")? {
        db.execute(
            "UPDATE share_links SET notified = 1 WHERE julianday(expires_at) <= julianday('now')",
            [],
        )?;
    }
    Ok(())
}

fn table_definition(db: &Connection, name: &str) -> ApiResult<String> {
    let sql: String = db.query_row(
        "SELECT sql FROM sqlite_schema WHERE type = 'table' AND name = ?1",
        [name],
        |row| row.get(0),
    )?;
    let start = sql
        .find('(')
        .ok_or_else(|| ApiError::internal("Invalid table definition"))?;
    Ok(sql[start..].to_owned())
}

fn upgrade_defaults(db: &Connection) -> ApiResult<()> {
    let definition = table_definition(db, "albums")?;
    // Change defaults for new albums without overwriting earlier publication
    // choices, download permissions, or unrecognized extension columns.
    let pattern = Regex::new(
        r#"(?i)(\b(?:published|show_on_homepage)\b[^,]*?\bdefault\s+)(?:1\b|true\b|'1'|"1"|\(\s*1\s*\))"#
    ).expect("static album default pattern");
    let changed = pattern.replace_all(&definition, "${1}0");
    if changed != definition {
        rebuild(db, "albums", &changed)?;
    }
    Ok(())
}

fn upgrade_share_links(db: &Connection) -> ApiResult<()> {
    let actions: Option<(String, String)> = db
        .query_row(
            "SELECT on_update, on_delete FROM pragma_foreign_key_list('share_links')
         WHERE \"from\" = 'album' AND \"table\" = 'albums'",
            [],
            |row| Ok((row.get(0)?, row.get(1)?)),
        )
        .optional()?;
    let definition = table_definition(db, "share_links")?;
    let modified = match actions {
        Some((update, delete)) if update == "CASCADE" && delete == "CASCADE" => return Ok(()),
        Some(_) => {
            let pattern = Regex::new(
                r#"(?i)\breferences\s+["\x60\[]?albums["\x60\]]?\s*\(\s*["\x60\[]?name["\x60\]]?\s*\)(?:\s+on\s+(?:update|delete)\s+(?:no action|set null|set default|restrict|cascade))*"#
            ).expect("static foreign key pattern");
            let replaced = pattern.replace(
                &definition,
                "REFERENCES albums(name) ON UPDATE CASCADE ON DELETE CASCADE",
            );
            if replaced == definition {
                return Err(ApiError::internal("Unrecognized share link reference"));
            }
            replaced.into_owned()
        }
        None => {
            let mut modified = definition;
            let index = modified
                .rfind(')')
                .ok_or_else(|| ApiError::internal("Invalid share link table"))?;
            modified.insert_str(
                index,
                ", FOREIGN KEY (album) REFERENCES albums(name) ON UPDATE CASCADE ON DELETE CASCADE",
            );
            modified
        }
    };
    rebuild(db, "share_links", &modified)
}

// SQLite cannot ALTER a column default or an existing foreign key. Keep the
// live column layout, dependent indexes, triggers, and AUTOINCREMENT watermark.
fn rebuild(db: &Connection, table: &str, definition: &str) -> ApiResult<()> {
    let mut sql = db.prepare(
        "SELECT sql FROM sqlite_schema WHERE tbl_name = ?1 AND type IN ('index', 'trigger')
         AND sql IS NOT NULL ORDER BY type, rowid",
    )?;
    let dependencies = sql
        .query_map([table], |row| row.get::<_, String>(0))?
        .collect::<rusqlite::Result<Vec<_>>>()?;
    let seq: Option<i64> = db
        .query_row(
            "SELECT seq FROM sqlite_sequence WHERE name = ?1",
            [table],
            |r| r.get(0),
        )
        .optional()?;
    let next = format!("{table}_migrating");
    db.execute(&format!("CREATE TABLE {next} {definition}"), [])?;
    db.execute(&format!("INSERT INTO {next} SELECT * FROM {table}"), [])?;
    db.execute(&format!("DROP TABLE {table}"), [])?;
    db.execute(&format!("ALTER TABLE {next} RENAME TO {table}"), [])?;
    if let Some(seq) = seq {
        db.execute(
            "UPDATE sqlite_sequence SET seq = max(seq, ?1) WHERE name = ?2",
            (seq, table),
        )?;
    }
    for statement in dependencies {
        db.execute(&statement, [])?;
    }
    Ok(())
}

fn import_milestones(db: &Connection, data: &Path) -> ApiResult<()> {
    let path = safe_path(data, &[".album-milestones.json"])?;
    if !path.try_exists()? {
        return Ok(());
    }
    let values: serde_json::Value = serde_json::from_slice(&fs::read(path)?)?;
    if let Some(values) = values.as_object() {
        let mut save = db.prepare(
            "INSERT INTO album_view_counts (album, view_count, last_milestone)
             SELECT name, 0, ?2 FROM albums WHERE name = ?1
             ON CONFLICT(album) DO UPDATE SET
             last_milestone = excluded.last_milestone
             WHERE excluded.last_milestone > album_view_counts.last_milestone",
        )?;
        for (album, milestone) in values {
            if let Some(value @ 0..=9_007_199_254_740_991) = milestone.as_i64() {
                save.execute((album, value))?;
            }
        }
    }
    Ok(())
}
