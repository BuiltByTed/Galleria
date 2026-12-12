//! Folder membership, visibility, batch deletion and image metadata APIs.
mod deletion;
mod metadata;
#[cfg(test)]
mod tests;

pub(crate) use deletion::delete_managed_albums;

use crate::albums::{notify, write};
use crate::{ApiError, ApiResult, App, Session, row, rows};
use axum::{
    Extension, Json, Router,
    extract::{Path, Query, State},
    routing::{delete, get, patch, put},
};
use rusqlite::{Connection, OptionalExtension, TransactionBehavior, params};
use serde::Deserialize;
use serde_json::{Value, json};
use std::collections::HashSet;

type Response = ApiResult<Json<Value>>;

pub fn routes() -> Router<App> {
    Router::new()
        .route("/api/folders", get(list).post(create))
        .route("/api/folders/{folder}", delete(remove))
        .route("/api/folders/{folder}/publish", patch(publish))
        .route("/api/folders/{folder}/albums/{album}", patch(move_legacy))
        // A folder named "sort-order" is valid. Axum prioritizes the static path.
        .route(
            "/api/folders/sort-order",
            put(sort).delete(remove_sort_order),
        )
        .merge(metadata::routes())
}

fn name_part(s: &str) -> Option<&str> {
    (s.len() <= 240
        && !s.trim().is_empty()
        && s.bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b' ' | b'-' | b'_')))
    .then(|| s.trim())
}

fn actor(session: &Session) -> ApiResult<String> {
    let user = session.manager()?;
    Ok(user
        .name
        .as_deref()
        .filter(|s| !s.is_empty())
        .unwrap_or(&user.email)
        .to_owned())
}

fn folder(db: &Connection, name: &str) -> ApiResult<(i64, bool)> {
    db.query_row(
        "SELECT id, published = 1 FROM album_folders WHERE name = ?",
        [name],
        |r| Ok((r.get(0)?, r.get(1)?)),
    )
    .optional()?
    .ok_or_else(|| ApiError::not_found("Folder not found"))
}

fn folder_json(mut value: Value) -> Value {
    value["published"] = Value::Bool(value["published"] == 1);
    value
}

fn members(db: &Connection, id: i64) -> ApiResult<Vec<String>> {
    let mut stmt = db.prepare(
        "SELECT name FROM albums WHERE folder_id = ?
        ORDER BY sort_order IS NULL, sort_order, name",
    )?;
    Ok(stmt
        .query_map([id], |r| r.get(0))?
        .collect::<Result<_, _>>()?)
}

fn album_names(names: &[String]) -> String {
    if names.is_empty() {
        "none".into()
    } else {
        names.join(", ")
    }
}

async fn list(State(app): State<App>, Extension(session): Extension<Session>) -> Response {
    session.auth()?;
    let folders = rows(
        &app.db()?,
        "SELECT * FROM album_folders
        ORDER BY sort_order IS NULL, sort_order, name",
        [],
    )?;
    Ok(Json(Value::Array(
        folders.into_iter().map(folder_json).collect(),
    )))
}

fn create_folder(db: &Connection, input: &Value) -> ApiResult<Value> {
    let raw = &input["name"];
    if raw.is_null() || raw == "" {
        return Err(ApiError::bad("Folder name is required"));
    }
    let name = raw.as_str().and_then(name_part).ok_or_else(|| {
        ApiError::bad(
            "Invalid folder name. Use only letters, numbers, spaces, hyphens, and underscores.",
        )
    })?;
    if input["published"] == true {
        return Err(ApiError::bad("Cannot publish an empty folder"));
    }
    row(
        db,
        "INSERT INTO album_folders(name,published) VALUES (?,0)
        ON CONFLICT(name) DO NOTHING RETURNING *",
        [name],
    )?
    .map(folder_json)
    .ok_or_else(|| ApiError::bad("Folder already exists"))
}

async fn create(
    State(app): State<App>,
    Extension(session): Extension<Session>,
    Json(input): Json<Value>,
) -> Response {
    let by = actor(&session)?;
    let folder = write(&app, move |_, db| create_folder(db, &input)).await?;
    notify(
        &app,
        "folderCreated",
        json!({"folderName": folder["name"], "createdBy": by}),
    );
    Ok(Json(folder))
}

#[derive(Deserialize)]
struct DeleteQuery {
    #[serde(rename = "deleteAlbums")]
    delete_albums: Option<String>,
}

async fn remove_sort_order(
    state: State<App>,
    session: Extension<Session>,
    query: Query<DeleteQuery>,
) -> Response {
    remove(state, session, Path("sort-order".to_owned()), query).await
}

async fn remove(
    State(app): State<App>,
    Extension(session): Extension<Session>,
    Path(name): Path<String>,
    Query(query): Query<DeleteQuery>,
) -> Response {
    let by = actor(&session)?;
    let name = name_part(&name)
        .ok_or_else(|| ApiError::bad("Invalid folder name"))?
        .to_owned();
    let delete = query.delete_albums.as_deref() == Some("true");
    let (name, names) = write(&app, move |app, db| {
        let names = if delete {
            let (id, _) = folder(db, &name)?;
            let names = members(db, id)?;
            delete_managed_albums(app, db, &names, Some(&name))?;
            names
        } else {
            release_folder(db, &name)?
        };
        Ok((name, names))
    })
    .await?;
    let action = if names.is_empty() {
        "empty"
    } else if delete {
        "deleted"
    } else {
        "released"
    };
    notify(
        &app,
        "folderDeleted",
        json!({
            "folderName": name, "deletedBy": by, "albumCount": names.len(),
            "albumNames": album_names(&names), "action": action
        }),
    );
    Ok(Json(json!({"success": true})))
}

fn release_folder(db: &mut Connection, name: &str) -> ApiResult<Vec<String>> {
    let tx = db.transaction_with_behavior(TransactionBehavior::Immediate)?;
    let (id, published) = folder(&tx, name)?;
    let names = members(&tx, id)?;
    // Legacy rows can have a published bit inside a private folder.
    // Clearing membership alone would inadvertently release them publicly.
    if tx.execute(
        "UPDATE albums SET folder_id = NULL, published = (published = 1 AND ?),
        updated_at = CURRENT_TIMESTAMP WHERE folder_id = ?",
        params![published, id],
    )? != names.len()
        || tx.execute("DELETE FROM album_folders WHERE id = ?", [id])? != 1
    {
        return Err(ApiError::conflict("Folder contents changed"));
    }
    tx.commit()?;
    Ok(names)
}

fn publish_folder(db: &mut Connection, name: &str, published: bool) -> ApiResult<Vec<String>> {
    let tx = db.transaction_with_behavior(TransactionBehavior::Immediate)?;
    let (id, _) = folder(&tx, name)?;
    let names = members(&tx, id)?;
    if published && names.is_empty() {
        return Err(ApiError::bad(
            "Cannot publish empty folder. Add albums to this folder first.",
        ));
    }
    if tx.execute(
        "UPDATE album_folders SET published = ?, updated_at = CURRENT_TIMESTAMP WHERE id = ?",
        params![published, id],
    )? != 1
        || tx.execute(
            "UPDATE albums SET published = ?, updated_at = CURRENT_TIMESTAMP WHERE folder_id = ?",
            params![published, id],
        )? != names.len()
    {
        return Err(ApiError::conflict("Folder contents changed"));
    }
    tx.commit()?;
    Ok(names)
}

async fn publish(
    State(app): State<App>,
    Extension(session): Extension<Session>,
    Path(name): Path<String>,
    Json(input): Json<Value>,
) -> Response {
    let by = actor(&session)?;
    let name = name_part(&name).ok_or_else(|| ApiError::bad("Invalid folder name"))?;
    let published = input["published"]
        .as_bool()
        .ok_or_else(|| ApiError::bad("Published state must be a boolean"))?;
    let name = name.to_owned();
    let (name, names) = write(&app, move |_, db| {
        let names = publish_folder(db, &name, published)?;
        Ok((name, names))
    })
    .await?;
    let (event, key) = if published {
        ("folderPublished", "publishedBy")
    } else {
        ("folderUnpublished", "unpublishedBy")
    };
    notify(
        &app,
        event,
        json!({
            "folderName": name, (key): by, "albumCount": names.len(), "albumNames": album_names(&names)
        }),
    );
    Ok(Json(
        json!({"success": true, "folder": name, "published": published, "albumsUpdated": names.len()}),
    ))
}

/// Caller owns media_lock. The modern endpoint may explicitly publish upon
/// entering a public folder. The legacy endpoint can only reduce visibility.
pub(crate) fn move_album_to_folder(
    db: &mut Connection,
    album: &str,
    target: Option<i64>,
    published: bool,
) -> ApiResult<()> {
    let tx = db.transaction_with_behavior(TransactionBehavior::Immediate)?;
    let previous: Option<i64> = tx
        .query_row(
            "SELECT folder_id FROM albums WHERE name = ?",
            [album],
            |r| r.get(0),
        )
        .optional()?
        .ok_or_else(|| ApiError::not_found("Album not found"))?;
    if let Some(id) = target {
        let current: bool = tx
            .query_row(
                "SELECT published = 1 FROM album_folders WHERE id = ?",
                [id],
                |r| r.get(0),
            )
            .optional()?
            .ok_or_else(|| ApiError::not_found("Folder not found"))?;
        if published && !current {
            return Err(ApiError::conflict(
                "Folder visibility changed. Refresh before moving the album.",
            ));
        }
    }
    if tx.execute("UPDATE albums SET folder_id = ?, published = ?, updated_at = CURRENT_TIMESTAMP WHERE name = ?",
        params![target, published, album])? != 1 {
        return Err(ApiError::conflict("Album changed during move"));
    }
    if previous != target
        && let Some(id) = previous
    {
        unpublish_if_empty(&tx, id)?;
    }
    tx.commit()?;
    Ok(())
}

fn unpublish_if_empty(db: &Connection, id: i64) -> ApiResult<()> {
    db.execute(
        "UPDATE album_folders SET published = 0, updated_at = CURRENT_TIMESTAMP
        WHERE id = ?1 AND NOT EXISTS (SELECT 1 FROM albums WHERE folder_id = ?1)",
        [id],
    )?;
    Ok(())
}

async fn move_legacy(
    State(app): State<App>,
    Extension(session): Extension<Session>,
    Path((name, album)): Path<(String, String)>,
) -> Response {
    session.manager()?;
    write(&app, move |_, db| {
        let album = name_part(&album).ok_or_else(|| ApiError::bad("Invalid album name"))?;
        let published = crate::access::published(db, album)?;
        let (target, visible) = if name == "none" {
            (None, published)
        } else {
            let (id, public) = folder(db, &name)?;
            (Some(id), published && public)
        };
        move_album_to_folder(db, album, target, visible)
    })
    .await?;
    Ok(Json(json!({"success": true})))
}

fn sort_folders(db: &mut Connection, input: &Value) -> ApiResult<()> {
    let orders = input["folderOrders"]
        .as_array()
        .ok_or_else(|| ApiError::bad("Invalid folder orders data"))?;
    let invalid = || ApiError::bad("Each folder must have name and sort_order");
    let stale = || ApiError::conflict("Failed to update folder order");
    let mut seen = HashSet::new();
    let tx = db.transaction_with_behavior(TransactionBehavior::Immediate)?;
    for order in orders {
        let name = order["name"].as_str().ok_or_else(invalid)?;
        let index = order["sort_order"]
            .as_i64()
            .filter(|n| (0..=9_007_199_254_740_991).contains(n))
            .ok_or_else(invalid)?;
        if name.is_empty() || !seen.insert(name) ||
            tx.execute("UPDATE album_folders SET sort_order = ?, updated_at = CURRENT_TIMESTAMP WHERE name = ?",
                params![index, name])? != 1 {
            return Err(stale());
        }
    }
    tx.commit()?;
    Ok(())
}

async fn sort(
    State(app): State<App>,
    Extension(session): Extension<Session>,
    Json(input): Json<Value>,
) -> Response {
    session.manager()?;
    write(&app, move |_, db| sort_folders(db, &input)).await?;
    Ok(Json(json!({"success": true})))
}
