use super::{folder as folder_state, unpublish_if_empty};
use crate::albums::{Renames, album_paths};
use crate::{ApiError, ApiResult, App, valid_name};
use axum::http::StatusCode;
use rusqlite::{Connection, OptionalExtension, TransactionBehavior};
use serde_json::json;
use std::{collections::HashSet, fs, io::ErrorKind};
use uuid::Uuid;

/// A directory stays on its original filesystem. If any operation fails before
/// the SQLite commit, restore the entire batch, including earlier albums.
fn stage_album(app: &App, staged: &mut Renames, name: &str) -> ApiResult<()> {
    for source in album_paths(app, name)? {
        match fs::symlink_metadata(&source) {
            Err(err) if err.kind() == ErrorKind::NotFound => continue,
            Err(err) => return Err(err.into()),
            Ok(meta) if !meta.is_dir() => {
                return Err(ApiError::internal("Unexpected album directory"));
            }
            _ => {}
        }
        let hidden = source.with_file_name(format!(".galleria-delete-{}", Uuid::new_v4()));
        staged.rename(source, hidden)?;
    }
    Ok(())
}

fn failed_album(name: &str, deleting_folder: bool) -> ApiError {
    if deleting_folder {
        ApiError::json(
            StatusCode::INTERNAL_SERVER_ERROR,
            json!({
                "error": "Failed to delete all albums; folder was not deleted",
                "failedAlbums": [name]
            }),
        )
    } else {
        ApiError::internal("Failed to delete album")
    }
}

/// Caller holds app.media_lock. Album state, metadata, cascaded share links
/// and optional folder removal are committed only after all directories move.
pub(crate) fn delete_managed_albums(
    app: &App,
    db: &mut Connection,
    albums: &[String],
    folder: Option<&str>,
) -> ApiResult<()> {
    let tx = db.transaction_with_behavior(TransactionBehavior::Immediate)?;
    let folder_id = folder
        .map(|name| folder_state(&tx, name).map(|(id, _)| id))
        .transpose()?;
    let mut seen = HashSet::new();
    let mut previous = HashSet::new();
    let failed = |name: &str| failed_album(name, folder.is_some());
    // Validate all stored names and membership before touching any paths.
    for name in albums {
        if !valid_name(name) || !seen.insert(name) {
            return Err(failed(name));
        }
        let owner: Option<i64> = tx
            .query_row("SELECT folder_id FROM albums WHERE name = ?", [name], |r| {
                r.get(0)
            })
            .optional()?
            .ok_or_else(|| failed(name))?;
        if folder_id.is_some() && owner != folder_id {
            return Err(failed(name));
        }
        if let Some(id) = owner {
            previous.insert(id);
        }
    }
    if let Some(id) = folder_id {
        let count: i64 = tx.query_row(
            "SELECT count(*) FROM albums WHERE folder_id = ?",
            [id],
            |r| r.get(0),
        )?;
        if count != albums.len() as i64 {
            return Err(ApiError::conflict("Folder contents changed"));
        }
    }

    let mut staged = Renames::default();
    for name in albums {
        stage_album(app, &mut staged, name).map_err(|_| failed(name))?;
        tx.execute("DELETE FROM image_metadata WHERE album = ?", [name])
            .map_err(|_| failed(name))?;
        if tx
            .execute("DELETE FROM albums WHERE name = ?", [name])
            .map_err(|_| failed(name))?
            != 1
        {
            return Err(failed(name));
        }
    }
    if let Some(id) = folder_id {
        if tx.execute("DELETE FROM album_folders WHERE id = ?", [id])? != 1 {
            return Err(ApiError::conflict("Folder contents changed"));
        }
    } else {
        for id in previous {
            unpublish_if_empty(&tx, id)?;
        }
    }
    tx.commit()?;
    staged.purge();
    Ok(())
}
