//! Offline inspection and repair commands. The backup entry point also works
//! before schema migration and must never initialize a missing database.
mod repair;
mod snapshot;
#[cfg(test)]
mod tests;

pub use snapshot::{backup, backup_for_command};

use crate::{ApiError, ApiResult, App, albums, safe_path};
use rusqlite::{Connection, OptionalExtension, TransactionBehavior};
use serde_json::Value;
use std::collections::{HashMap, HashSet};
use std::fs;

pub async fn run(app: &App, command: &str, args: &[String]) -> ApiResult<()> {
    match command {
        "backup" | "backup-database" => {
            let data = app.data.clone();
            let args = args.to_vec();
            let directory =
                tokio::task::spawn_blocking(move || backup_for_command(&data, &args)).await??;
            println!("{}", directory.display());
            let bytes = fs::metadata(directory.join("gallery.db"))?.len();
            let details = serde_json::json!({
                "filename": directory.file_name().unwrap_or_default().to_string_lossy(),
                "size": format!("{:.2} MB", bytes as f64 / 1_048_576.0),
            });
            if crate::notify::send(app, "databaseBackupCompleted", details)
                .await
                .is_err()
            {
                tracing::warn!("Backup completed, but notification failed");
            }
            return Ok(());
        }
        "check-album-images" | "compare-db-and-json" => {
            let [album] = args else {
                return Err(ApiError::bad(format!("Usage: {command} <album>")));
            };
            let compare = command == "compare-db-and-json";
            let app = app.clone();
            let name = album.clone();
            return tokio::task::spawn_blocking(move || {
                let db = app.db()?;
                if compare {
                    compare_album(&app, &db, &name)
                } else {
                    inspect_album(&db, &name)
                }
            })
            .await?;
        }
        "delete-all-albums" => {
            if args != ["--confirm-delete-all-albums"] {
                return Err(ApiError::bad(
                    "Stop the gallery and back up storage before running delete-all-albums --confirm-delete-all-albums",
                ));
            }
            return albums::write(app, delete_all).await;
        }
        "normalize-all-filenames"
        | "collapse-spaces-in-db"
        | "sync-db-to-disk"
        | "fix-duplicate-images" => {}
        _ => return Err(ApiError::bad(format!("Unknown command {command}"))),
    }

    let apply = match args {
        [] => false,
        [flag] if flag == "--apply" => true,
        _ => return Err(ApiError::bad(format!("Usage: {command} [--apply]"))),
    };
    let command = command.to_owned();
    if apply {
        albums::write(app, move |app, db| repair::run(app, db, &command, true)).await
    } else {
        let app = app.clone();
        tokio::task::spawn_blocking(move || {
            let mut db = app.db()?;
            db.pragma_update(None, "query_only", true)?;
            repair::run(&app, &mut db, &command, false)
        })
        .await?
    }
}

fn inspect_album(db: &Connection, album: &str) -> ApiResult<()> {
    let mut stmt = db.prepare(
        "SELECT id, filename, coalesce(title,''), sort_order, created_at
        FROM image_metadata WHERE album = ?1 ORDER BY sort_order IS NULL, sort_order, filename",
    )?;
    let mut rows = stmt.query([album])?;
    let mut seen = HashMap::new();
    let mut count = 0;
    println!("Album {album:?}");
    while let Some(row) = rows.next()? {
        count += 1;
        let id: i64 = row.get(0)?;
        let filename: String = row.get(1)?;
        let title: String = row.get(2)?;
        let order: Option<i64> = row.get(3)?;
        let created: Option<String> = row.get(4)?;
        let normalized = repair::normalized(&filename);
        println!(
            "{count}. ID {id} | sort_order {order:?} | filename {filename:?} | title {title:?} | normalized {normalized:?} | created {created:?}"
        );
        if let Some(previous) = seen.insert(normalized, id) {
            println!("Possible duplicate: IDs {previous}, {id}");
        }
    }
    println!("{count} media in album");
    Ok(())
}

fn compare_album(app: &App, db: &Connection, album: &str) -> ApiResult<()> {
    if !albums::valid_album(album) || albums::reserved(album) {
        return Err(ApiError::bad("Invalid album name"));
    }
    let path = safe_path(&app.data, &["albums-data", &format!("{album}.json")])?;
    if !path.is_file() {
        return Err(ApiError::not_found("Static album JSON not found"));
    }
    let cached: Value = serde_json::from_reader(fs::File::open(path)?)?;
    let tx = db.unchecked_transaction()?;
    let downloads = tx
        .query_row(
            &format!(
                "SELECT downloads_enabled FROM albums a WHERE a.name=?1 AND {}",
                crate::gallery::VISIBLE
            ),
            [album],
            |row| row.get::<_, bool>(0),
        )
        .optional()?
        .ok_or_else(|| ApiError::conflict("Cached JSON belongs to a missing or private album"))?;
    let actual = crate::gallery::album_json(&tx, album, downloads)?;
    tx.commit()?;
    if actual != cached {
        fn names(v: &Value) -> HashSet<&str> {
            v.as_array()
                .into_iter()
                .flatten()
                .filter_map(|item| item[0].as_str())
                .collect()
        }
        let a = names(&actual);
        let b = names(&cached);
        for file in a.difference(&b) {
            println!("Only in database: {file:?}");
        }
        for file in b.difference(&a) {
            println!("Only in JSON: {file:?}");
        }
        return Err(ApiError::conflict(
            "Album files, metadata or order differ. Regenerate static JSON.",
        ));
    }
    println!("Database and JSON are in sync.");
    Ok(())
}

fn delete_all(app: &App, db: &mut Connection) -> ApiResult<()> {
    let tx = db.transaction_with_behavior(TransactionBehavior::Immediate)?;
    let names = tx
        .prepare("SELECT name FROM albums")?
        .query_map([], |row| row.get::<_, String>(0))?
        .collect::<rusqlite::Result<Vec<_>>>()?;
    let mut moved = albums::Renames::default();
    for name in &names {
        for path in albums::album_paths(app, name)? {
            if !path.try_exists()? {
                continue;
            }
            if !path.is_dir() {
                return Err(ApiError::conflict("Unexpected album path type"));
            }
            // Stage beside the original so storage mounted per variant works.
            let staged = path.with_file_name(format!(".delete-album-{}", crate::random_hex(16)));
            moved.rename(path, staged)?;
        }
    }
    tx.execute_batch(
        "DELETE FROM image_metadata WHERE album IN (SELECT name FROM albums); DELETE FROM albums;",
    )?;
    tx.commit()?;
    moved.purge();
    println!("Cleared {} registered albums.", names.len());
    Ok(())
}
