//! Manager-only album mutations. Readers use the database's effective visibility;
//! an album cannot be published through a private containing folder.
use crate::{ApiError, ApiResult, App, Session, safe_path};
use axum::{
    Extension, Json, Router,
    extract::{Path, State},
    http::StatusCode,
    routing::{delete, patch, post, put},
};
use rusqlite::{Connection, OptionalExtension, params};
use serde_json::{Value, json};
use std::{collections::HashSet, fs};

mod files;
use files::is_media;
pub(crate) use files::{Renames, album_paths, media_paths};
pub(crate) use files::{is_video, poster_conflict, poster_key};

#[cfg(test)]
mod tests;

pub fn routes() -> Router<App> {
    Router::new()
        .route("/api/albums", post(create))
        .route(
            "/api/albums/sort-order",
            put(sort_albums).delete(delete_sort_order),
        )
        .route("/api/albums/{album}", delete(delete_album))
        .route("/api/albums/{album}/rename", put(rename).patch(rename))
        .route("/api/albums/{album}/move", put(move_album))
        .route("/api/albums/{album}/publish", patch(publish))
        .route("/api/albums/{album}/visibility", patch(visibility))
        .route("/api/albums/{album}/show-on-homepage", patch(homepage))
        .route("/api/albums/{album}/photo-order", post(sort_photos))
        .route("/api/albums/{album}/photos/{photo}", delete(delete_media))
        .route("/api/albums/{album}/photos/{photo}/move", post(move_media))
}

pub(crate) fn valid_album(name: &str) -> bool {
    !name.is_empty()
        && name.len() <= 240
        && name.trim() == name
        && name
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b' ' | b'-' | b'_'))
}

pub(crate) fn reserved(name: &str) -> bool {
    matches!(
        name.to_ascii_lowercase().as_str(),
        "homepage" | "albums-list" | "_metadata"
    )
}

fn check_album(name: &str) -> ApiResult<()> {
    if valid_album(name) {
        Ok(())
    } else {
        Err(ApiError::bad("Invalid album name"))
    }
}

fn flag(body: &Value, key: &str) -> ApiResult<Option<bool>> {
    body.get(key)
        .map(|value| {
            value
                .as_bool()
                .ok_or_else(|| ApiError::bad(format!("{key} must be a boolean")))
        })
        .transpose()
}

fn manager_name(session: &Session) -> ApiResult<String> {
    let user = session.manager()?;
    Ok(user
        .name
        .as_ref()
        .filter(|name| !name.is_empty())
        .unwrap_or(&user.email)
        .clone())
}

pub(crate) fn notify(app: &App, event: &'static str, details: Value) {
    let app = app.clone();
    tokio::spawn(async move {
        if crate::notify::send(&app, event, details).await.is_err() {
            tracing::warn!(event, "Failed to send album notification");
        }
    });
}

// Move the guard into the worker. Cancelling a request must not release the
// lock before a blocking filesystem operation and its rollback have finished.
pub(crate) async fn write<T, F>(app: &App, operation: F) -> ApiResult<T>
where
    T: Send + 'static,
    F: FnOnce(&App, &mut Connection) -> ApiResult<T> + Send + 'static,
{
    let guard = app.media_lock.clone().lock_owned().await;
    let worker = app.clone();
    let result = tokio::task::spawn_blocking(move || {
        let _guard = guard;
        operation(&worker, &mut worker.db()?)
    })
    .await??;
    // Generation serializes its own snapshots. Never leave the DB transaction
    // open while waiting on another worker or report a committed mutation twice.
    if crate::static_json::generate(app).await.is_err() {
        tracing::error!("Failed to refresh static album data after mutation");
    }
    Ok(result)
}

#[derive(Copy, Clone, Debug)]
struct Album {
    published: bool,
    folder_public: bool,
    homepage: bool,
    downloads: bool,
}

fn state(db: &Connection, name: &str) -> ApiResult<Option<Album>> {
    Ok(db
        .query_row(
            "SELECT a.published, a.folder_id IS NULL OR COALESCE(f.published,0) = 1,
                a.show_on_homepage, a.downloads_enabled
         FROM albums a LEFT JOIN album_folders f ON f.id = a.folder_id WHERE a.name = ?1",
            [name],
            |row| {
                let folder_public = row.get::<_, bool>(1)?;
                Ok(Album {
                    published: row.get::<_, bool>(0)? && folder_public,
                    folder_public,
                    homepage: row.get(2)?,
                    downloads: row.get(3)?,
                })
            },
        )
        .optional()?)
}

fn require_album(db: &Connection, name: &str) -> ApiResult<Album> {
    check_album(name)?;
    state(db, name)?.ok_or_else(|| ApiError::not_found("Album not found"))
}

fn album_in_use(db: &Connection, name: &str) -> ApiResult<bool> {
    Ok(db.query_row(
        "SELECT EXISTS(SELECT 1 FROM albums WHERE name = ?1)
         OR EXISTS(SELECT 1 FROM image_metadata WHERE album = ?1)",
        [name],
        |row| row.get(0),
    )?)
}

async fn create(
    State(app): State<App>,
    Extension(session): Extension<Session>,
    Json(body): Json<Value>,
) -> ApiResult<Json<Value>> {
    let actor = manager_name(&session)?;
    let name = body["name"]
        .as_str()
        .ok_or_else(|| ApiError::bad("Album name is required"))?
        .trim()
        .to_owned();
    check_album(&name)?;
    if reserved(&name) {
        return Err(ApiError::json(
            StatusCode::BAD_REQUEST,
            json!({
                "error":"RESERVED_NAME", "message":"This album name is reserved for generated gallery data."
            }),
        ));
    }
    let folder = match &body["folder_id"] {
        Value::Null => None,
        id => Some(id.as_i64().ok_or_else(|| ApiError::bad("Invalid folder"))?),
    };
    let name = write(&app, move |app, db| {
        let tx = db.transaction()?;
        if let Some(id) = folder {
            let exists: bool = tx.query_row(
                "SELECT EXISTS(SELECT 1 FROM album_folders WHERE id=?)",
                [id],
                |row| row.get(0),
            )?;
            if !exists {
                return Err(ApiError::bad("Invalid folder"));
            }
        }
        let paths = album_paths(app, &name)?;
        if album_in_use(&tx, &name)? || paths.iter().any(|path| path.exists()) {
            return Err(ApiError::conflict("Album already exists"));
        }
        tx.execute(
            "INSERT INTO albums(name,published,folder_id) VALUES(?1,0,?2)",
            params![name, folder],
        )?;
        fs::create_dir_all(safe_path(&app.data, &["photos"])?)?;
        fs::create_dir(&paths[0])?;
        if let Err(err) = tx.commit() {
            // Never recursively remove files created by another process.
            if fs::remove_dir(&paths[0]).is_err() {
                tracing::warn!("Unable to remove new album directory after rollback");
            }
            return Err(err.into());
        }
        Ok(name)
    })
    .await?;
    notify(
        &app,
        "albumCreated",
        json!({"albumName":name,"createdBy":actor}),
    );
    Ok(Json(json!({"success":true,"album":name})))
}

fn rename_error(status: StatusCode, code: &str, message: &str) -> ApiError {
    ApiError::json(status, json!({"errorCode":code,"error":message}))
}

fn rename_on_disk(app: &App, db: &mut Connection, old: &str, new: &str) -> ApiResult<()> {
    let old_paths = album_paths(app, old)?;
    let new_paths = album_paths(app, new)?;
    let tx = db.transaction()?;
    if !old_paths[0].is_dir() || state(&tx, old)?.is_none() {
        return Err(rename_error(
            StatusCode::NOT_FOUND,
            "ALBUM_NOT_FOUND",
            "Album not found",
        ));
    }
    if album_in_use(&tx, new)? || new_paths.iter().any(|path| path.exists()) {
        return Err(rename_error(
            StatusCode::CONFLICT,
            "ALBUM_EXISTS",
            "An album with that name already exists",
        ));
    }
    let mut changes = Renames::default();
    for (from, to) in old_paths.into_iter().zip(new_paths) {
        if from.try_exists()? {
            if !from.is_dir() {
                return Err(ApiError::conflict("Invalid album directory"));
            }
            changes.rename(from, to)?;
        }
    }

    // Rename the album first so foreign keys update before the trigger that
    // revokes share links for individual videos moved between albums.
    let database_error = || {
        rename_error(
            StatusCode::INTERNAL_SERVER_ERROR,
            "DATABASE_UPDATE_FAILED",
            "Failed to update database",
        )
    };
    let changed = tx
        .execute(
            "UPDATE albums SET name=?1, updated_at=CURRENT_TIMESTAMP WHERE name=?2",
            [new, old],
        )
        .map_err(|_| database_error())?;
    if changed != 1 {
        return Err(database_error());
    }
    tx.execute(
        "UPDATE image_metadata SET album=?1, updated_at=CURRENT_TIMESTAMP WHERE album=?2",
        [new, old],
    )
    .map_err(|_| database_error())?;
    tx.commit().map_err(|_| database_error())?;
    changes.commit();
    Ok(())
}

async fn rename(
    State(app): State<App>,
    Extension(session): Extension<Session>,
    Path(old): Path<String>,
    Json(body): Json<Value>,
) -> ApiResult<Json<Value>> {
    session.manager()?;
    if !valid_album(&old) {
        return Err(rename_error(
            StatusCode::BAD_REQUEST,
            "INVALID_ALBUM_NAME",
            "Invalid album name",
        ));
    }
    let new = body["newName"]
        .as_str()
        .filter(|s| !s.is_empty())
        .ok_or_else(|| {
            rename_error(
                StatusCode::BAD_REQUEST,
                "NAME_REQUIRED",
                "New name is required",
            )
        })?
        .trim()
        .to_owned();
    if !valid_album(&new) {
        return Err(rename_error(
            StatusCode::BAD_REQUEST,
            "INVALID_NEW_NAME",
            "Invalid new album name",
        ));
    }
    if reserved(&new) {
        return Err(rename_error(
            StatusCode::BAD_REQUEST,
            "RESERVED_NAME",
            "This album name is reserved",
        ));
    }
    if old == new {
        return Err(rename_error(
            StatusCode::BAD_REQUEST,
            "NAME_UNCHANGED",
            "New name is the same as old name",
        ));
    }
    write(&app, move |app, db| {
        rename_on_disk(app, db, &old, &new).map_err(|err| {
            if err.status.is_server_error() && err.body.get("errorCode").is_none() {
                rename_error(
                    StatusCode::INTERNAL_SERVER_ERROR,
                    "RENAME_FAILED",
                    "Failed to rename album",
                )
            } else {
                err
            }
        })?;
        Ok(Json(json!({"success":true,"newName":new})))
    })
    .await
}

async fn delete_album(
    State(app): State<App>,
    Extension(session): Extension<Session>,
    Path(album): Path<String>,
) -> ApiResult<Json<Value>> {
    let actor = manager_name(&session)?;
    let album = write(&app, move |app, db| {
        require_album(db, &album)?;
        crate::folders::delete_managed_albums(app, db, std::slice::from_ref(&album), None)?;
        Ok(album)
    })
    .await?;
    notify(
        &app,
        "albumDeleted",
        json!({"albumName":album,"deletedBy":actor}),
    );
    Ok(Json(json!({"success":true})))
}

// The static sort route also matches an album literally named "sort-order".
async fn delete_sort_order(
    state: State<App>,
    session: Extension<Session>,
) -> ApiResult<Json<Value>> {
    delete_album(state, session, Path("sort-order".to_owned())).await
}

fn move_into_folder(db: &mut Connection, album: &str, body: &Value) -> ApiResult<()> {
    let old = require_album(db, album)?;
    let expected = flag(body, "expectedPublished")?;
    let published = flag(body, "published")?;
    let target: Option<(i64, bool)> = match (body.get("folderName"), body.get("folder_id")) {
        (Some(Value::Null), None) | (None, Some(Value::Null)) => None,
        (Some(Value::String(name)), None) => {
            let folder = db
                .query_row(
                    "SELECT id,published=1 FROM album_folders WHERE name=?1",
                    [name],
                    |r| Ok((r.get(0)?, r.get(1)?)),
                )
                .optional()?;
            Some(folder.ok_or_else(|| ApiError::not_found("Folder not found"))?)
        }
        (None, Some(id)) if id.is_i64() => {
            let folder = db
                .query_row(
                    "SELECT id,published=1 FROM album_folders WHERE id=?1",
                    [id.as_i64()],
                    |r| Ok((r.get(0)?, r.get(1)?)),
                )
                .optional()?;
            Some(folder.ok_or_else(|| ApiError::not_found("Folder not found"))?)
        }
        _ => return Err(ApiError::bad("Invalid move destination")),
    };
    let (folder, public) = match target {
        Some((id, public)) => {
            if expected.is_some_and(|value| value != public) {
                return Err(ApiError::conflict(
                    "Folder visibility changed. Refresh before moving the album.",
                ));
            }
            (Some(id), public)
        }
        None => (None, published.unwrap_or(old.published)),
    };
    crate::folders::move_album_to_folder(db, album, folder, public)
}

async fn move_album(
    State(app): State<App>,
    Extension(session): Extension<Session>,
    Path(album): Path<String>,
    Json(body): Json<Value>,
) -> ApiResult<Json<Value>> {
    session.manager()?;
    write(&app, move |_, db| move_into_folder(db, &album, &body)).await?;
    Ok(Json(json!({"success":true})))
}

#[derive(Clone, Copy, Debug)]
enum Change {
    Publish(bool),
    Homepage(bool),
    Visibility {
        published: bool,
        homepage: bool,
        downloads: bool,
    },
}

fn set_visibility(
    app: &App,
    db: &mut Connection,
    album: &str,
    change: Change,
) -> ApiResult<(Album, Album)> {
    check_album(album)?;
    if !safe_path(&app.data, &["photos", album])?.is_dir() {
        return Err(ApiError::not_found("Album not found"));
    }
    let tx = db.transaction()?;
    // Manually created album directories can be published before their first sync.
    if !matches!(change, Change::Homepage(_)) {
        tx.execute(
            "INSERT INTO albums(name,published) VALUES(?1,0) ON CONFLICT(name) DO NOTHING",
            [album],
        )?;
    }
    let previous = require_album(&tx, album)?;
    let mut updated = previous;
    match change {
        Change::Publish(value) => updated.published = value,
        Change::Homepage(value) => {
            if !previous.published {
                return Err(ApiError::bad(
                    "Cannot set homepage visibility for unpublished album",
                ));
            }
            updated.homepage = value;
        }
        Change::Visibility {
            published,
            homepage,
            downloads,
        } => {
            updated.published = published;
            updated.homepage = published && homepage;
            updated.downloads = downloads;
        }
    }
    if updated.published && !updated.folder_public {
        return Err(ApiError::conflict("Publish the containing folder first"));
    }
    tx.execute(
        "UPDATE albums SET published=?1, show_on_homepage=?2, downloads_enabled=?3,
            updated_at=CURRENT_TIMESTAMP WHERE name=?4",
        params![
            updated.published,
            updated.homepage,
            updated.downloads,
            album
        ],
    )?;
    tx.commit()?;
    Ok((previous, updated))
}

async fn apply_visibility(
    app: App,
    session: Session,
    album: String,
    change: Change,
) -> ApiResult<Json<Value>> {
    let actor = manager_name(&session)?;
    let (previous, updated, album) = write(&app, move |app, db| {
        let (previous, updated) = set_visibility(app, db, &album, change)?;
        Ok((previous, updated, album))
    })
    .await?;
    if previous.published != updated.published || matches!(change, Change::Publish(_)) {
        if updated.published {
            notify(
                &app,
                "albumPublished",
                json!({"albumName":album,"publishedBy":actor}),
            );
        } else {
            notify(
                &app,
                "albumUnpublished",
                json!({"albumName":album,"unpublishedBy":actor}),
            );
        }
    }
    if previous.homepage != updated.homepage || matches!(change, Change::Homepage(_)) {
        let (action, preposition) = if updated.homepage {
            ("added", "to")
        } else {
            ("removed", "from")
        };
        notify(
            &app,
            "homepageUpdated",
            json!({
                "albumName":album,"updatedBy":actor,"action":action,"preposition":preposition
            }),
        );
    }
    Ok(Json(match change {
        Change::Publish(_) => json!({"success":true,"album":album,"published":updated.published}),
        Change::Homepage(_) => {
            json!({"success":true,"album":album,"showOnHomepage":updated.homepage})
        }
        Change::Visibility { .. } => json!({
            "success":true,"album":album,"published":updated.published,
            "showOnHomepage":updated.homepage,"downloadsEnabled":updated.downloads
        }),
    }))
}

fn required_flag(body: &Value, key: &str) -> ApiResult<bool> {
    flag(body, key)?.ok_or_else(|| ApiError::bad(format!("{key} must be a boolean")))
}

async fn publish(
    State(app): State<App>,
    Extension(session): Extension<Session>,
    Path(album): Path<String>,
    Json(body): Json<Value>,
) -> ApiResult<Json<Value>> {
    session.manager()?;
    apply_visibility(
        app,
        session,
        album,
        Change::Publish(required_flag(&body, "published")?),
    )
    .await
}

async fn homepage(
    State(app): State<App>,
    Extension(session): Extension<Session>,
    Path(album): Path<String>,
    Json(body): Json<Value>,
) -> ApiResult<Json<Value>> {
    session.manager()?;
    apply_visibility(
        app,
        session,
        album,
        Change::Homepage(required_flag(&body, "showOnHomepage")?),
    )
    .await
}

async fn visibility(
    State(app): State<App>,
    Extension(session): Extension<Session>,
    Path(album): Path<String>,
    Json(body): Json<Value>,
) -> ApiResult<Json<Value>> {
    session.manager()?;
    apply_visibility(
        app,
        session,
        album,
        Change::Visibility {
            published: required_flag(&body, "published")?,
            homepage: required_flag(&body, "showOnHomepage")?,
            downloads: required_flag(&body, "downloadsEnabled")?,
        },
    )
    .await
}

fn reorder_albums(db: &mut Connection, body: &Value) -> ApiResult<()> {
    let orders = body["albumOrders"]
        .as_array()
        .ok_or_else(|| ApiError::bad("Invalid album orders data"))?;
    let invalid = || ApiError::bad("Each album must have name and sort_order");
    let mut seen = HashSet::new();
    let tx = db.transaction()?;
    {
        let mut update = tx.prepare(
            "UPDATE albums SET sort_order=?1,updated_at=CURRENT_TIMESTAMP WHERE name=?2",
        )?;
        for entry in orders {
            let name = entry["name"]
                .as_str()
                .filter(|name| !name.is_empty())
                .ok_or_else(invalid)?;
            let order = entry["sort_order"]
                .as_i64()
                .filter(|n| (0..=9_007_199_254_740_991).contains(n))
                .ok_or_else(invalid)?;
            if !seen.insert(name) || update.execute(params![order, name])? != 1 {
                return Err(ApiError::conflict("Failed to update album order"));
            }
        }
    }
    tx.commit()?;
    Ok(())
}

async fn sort_albums(
    State(app): State<App>,
    Extension(session): Extension<Session>,
    Json(body): Json<Value>,
) -> ApiResult<Json<Value>> {
    session.manager()?;
    write(&app, move |_, db| reorder_albums(db, &body)).await?;
    Ok(Json(json!({"success":true})))
}

fn reorder_photos(db: &mut Connection, album: &str, body: &Value) -> ApiResult<()> {
    let prepend = flag(body, "prepend")?.unwrap_or(false);
    let order = body["photoOrder"]
        .as_array()
        .ok_or_else(|| ApiError::bad("photoOrder must be an array"))?;
    let stale = || ApiError::conflict("Failed to update photo order");
    let mut seen = HashSet::new();
    let mut names = Vec::with_capacity(order.len());
    for entry in order {
        let filename = entry["filename"]
            .as_str()
            .filter(|s| is_media(s))
            .ok_or_else(|| ApiError::bad("Invalid photo filename"))?;
        if !seen.insert(filename) {
            return Err(stale());
        }
        names.push(filename.to_owned());
    }

    let tx = db.transaction()?;
    require_album(&tx, album)?;
    if prepend {
        // The UI supplies just the completed batch in selection order. Leave
        // concurrent uploads and other unlisted entries in their display order.
        let mut existing = tx.prepare(
            "SELECT filename FROM image_metadata WHERE album=?1
             ORDER BY sort_order IS NULL,sort_order,filename",
        )?;
        for name in existing.query_map([album], |r| r.get::<_, String>(0))? {
            let name = name?;
            if !seen.contains(name.as_str()) {
                names.push(name);
            }
        }
    }
    {
        let mut update = tx.prepare(
            "UPDATE image_metadata SET sort_order=?1,updated_at=CURRENT_TIMESTAMP WHERE album=?2 AND filename=?3"
        )?;
        for (position, name) in names.iter().enumerate() {
            if update.execute(params![position as i64, album, name])? != 1 {
                return Err(stale());
            }
        }
    }
    tx.commit()?;
    Ok(())
}

async fn sort_photos(
    State(app): State<App>,
    Extension(session): Extension<Session>,
    Path(album): Path<String>,
    Json(body): Json<Value>,
) -> ApiResult<Json<Value>> {
    session.manager()?;
    write(&app, move |_, db| reorder_photos(db, &album, &body)).await?;
    Ok(Json(json!({"success":true})))
}

fn check_media(album: &str, photo: &str) -> ApiResult<()> {
    if !valid_album(album) || !is_media(photo) {
        return Err(ApiError::bad("Invalid album or photo name"));
    }
    Ok(())
}

fn remove_media(app: &App, db: &mut Connection, album: &str, photo: &str) -> ApiResult<()> {
    check_media(album, photo)?;
    let tx = db.transaction()?;
    require_album(&tx, album)?;
    let staged = files::stage_deletion(app, album, photo)?;
    tx.execute(
        "DELETE FROM image_metadata WHERE album=?1 AND filename=?2",
        [album, photo],
    )?;
    tx.commit()?;
    staged.purge();
    Ok(())
}

async fn delete_media(
    State(app): State<App>,
    Extension(session): Extension<Session>,
    Path((album, photo)): Path<(String, String)>,
) -> ApiResult<Json<Value>> {
    session.manager()?;
    write(&app, move |app, db| remove_media(app, db, &album, &photo)).await?;
    Ok(Json(json!({"success":true})))
}

fn duplicate_media() -> ApiError {
    ApiError::json(
        StatusCode::CONFLICT,
        json!({
            "error":"A photo with this filename already exists in the destination album",
            "code":"DESTINATION_EXISTS"
        }),
    )
}

fn append_order(db: &Connection, album: &str) -> ApiResult<i64> {
    // Numbered entries display first. Give existing null entries stable keys
    // before appending, otherwise the moved item would jump ahead of them.
    let mut position: i64 = db.query_row(
        "SELECT COALESCE(MAX(sort_order), -1) FROM image_metadata WHERE album=?1",
        [album],
        |r| r.get(0),
    )?;
    let ids = db
        .prepare(
            "SELECT id FROM image_metadata WHERE album=?1 AND sort_order IS NULL ORDER BY filename",
        )?
        .query_map([album], |r| r.get::<_, i64>(0))?
        .collect::<Result<Vec<_>, _>>()?;
    let mut update = db.prepare("UPDATE image_metadata SET sort_order=?1 WHERE id=?2")?;
    let overflow = || ApiError::conflict("Album ordering must be reset");
    for id in ids {
        position = position.checked_add(1).ok_or_else(overflow)?;
        update.execute([position, id])?;
    }
    position.checked_add(1).ok_or_else(overflow)
}

fn transfer_media(
    app: &App,
    db: &mut Connection,
    source: &str,
    destination: &str,
    filename: &str,
    expected: Option<bool>,
) -> ApiResult<()> {
    check_media(source, filename)?;
    check_album(destination)?;
    if source == destination {
        return Err(ApiError::bad("Source and destination albums are the same"));
    }
    let tx = db.transaction_with_behavior(rusqlite::TransactionBehavior::Immediate)?;
    require_album(&tx, source)?;
    let target = state(&tx, destination)?
        .ok_or_else(|| ApiError::not_found("Destination album not found"))?;
    if expected.is_some_and(|public| public != target.published) {
        return Err(ApiError::json(
            StatusCode::CONFLICT,
            json!({
                "error":"Destination album visibility changed. Refresh before moving the photo.",
                "code":"DESTINATION_VISIBILITY_CHANGED"
            }),
        ));
    }
    if tx.query_row(
        "SELECT EXISTS(SELECT 1 FROM image_metadata WHERE album=?1 AND filename=?2)",
        [destination, filename],
        |r| r.get::<_, bool>(0),
    )? {
        return Err(duplicate_media());
    }

    let moved = files::stage_move(app, source, destination, filename)?;
    let next = append_order(&tx, destination)?;
    let changed = tx.execute(
        "UPDATE image_metadata SET album=?1,sort_order=?2,updated_at=CURRENT_TIMESTAMP
         WHERE album=?3 AND filename=?4",
        params![destination, next, source, filename],
    )?;
    if changed == 0 {
        let kind = if is_video(filename) { "video" } else { "photo" };
        tx.execute(
            "INSERT INTO image_metadata(album,filename,media_type,sort_order) VALUES(?1,?2,?3,?4)",
            params![destination, filename, kind, next],
        )?;
    }
    tx.commit()?;
    moved.commit();
    Ok(())
}

async fn move_media(
    State(app): State<App>,
    Extension(session): Extension<Session>,
    Path((source, photo)): Path<(String, String)>,
    Json(body): Json<Value>,
) -> ApiResult<Json<Value>> {
    session.manager()?;
    let destination = body["destinationAlbum"]
        .as_str()
        .or_else(|| body["targetAlbum"].as_str())
        .ok_or_else(|| ApiError::bad("Invalid destination album"))?
        .to_owned();
    let expected = flag(&body, "expectedPublished")?;
    write(&app, move |app, db| {
        transfer_media(app, db, &source, &destination, &photo, expected)?;
        Ok(Json(json!({
            "success":true, "sourceAlbum":source, "destinationAlbum":destination,"filename":photo
        })))
    })
    .await
}
