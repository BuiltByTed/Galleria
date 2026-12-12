//! Public gallery endpoints. Album responses always use current SQLite state,
//! never a cached copy with stale publication or download permissions.
use crate::{ApiError, ApiResult, App, Session, access, notify, row, rows, safe_path};
use axum::{
    Extension, Json, Router,
    extract::{Path, Query, State},
    http::{HeaderMap, HeaderValue, Method, StatusCode, header},
    middleware,
    response::Response,
    routing::get,
};
use rand::seq::SliceRandom;
use rusqlite::{Connection, OptionalExtension};
use serde::Deserialize;
use serde_json::{Value, json};
use std::fs;
use tokio::task::spawn_blocking;

mod media;
mod metadata;
pub use media::{album_json, homepage_json, media_response};
#[cfg(test)]
mod tests;

pub fn routes() -> Router<App> {
    Router::new()
        .route("/api/albums", get(albums))
        .route("/api/albums/homepage/photos-json", get(homepage))
        .route("/api/albums/{album}/photos-json", get(compact))
        .route("/api/albums/{album}/photos", get(photos))
        .route("/api/random-photos", get(random_photos))
        .route("/api/shared/{secretKey}", get(shared))
        .route("/api/photos/{album}/{filename}/exif", get(metadata::photo))
        .route(
            "/api/videos/{album}/{filename}/metadata",
            get(metadata::video),
        )
        .layer(middleware::map_response(no_store))
}

async fn no_store(mut response: Response) -> Response {
    response.headers_mut().insert(
        header::CACHE_CONTROL,
        HeaderValue::from_static("private, no-store"),
    );
    response
}

#[derive(Deserialize)]
struct AccessQuery {
    key: Option<String>,
}

// Match albums::valid_album and !albums::reserved on legacy rows. Keep
// orphaned folders private, just like explicitly unpublished folders.
pub(crate) const VISIBLE: &str = "a.published = 1
    AND length(a.name) BETWEEN 1 AND 240 AND trim(a.name) = a.name
    AND instr(a.name, char(0)) = 0 AND a.name NOT GLOB '*[^a-zA-Z0-9 _-]*'
    AND a.name COLLATE NOCASE NOT IN ('homepage', 'albums-list', '_metadata')
    AND (a.folder_id IS NULL OR EXISTS (
        SELECT 1 FROM album_folders f WHERE f.id = a.folder_id AND f.published = 1
    ))";

fn album_name(name: &str) -> ApiResult<&str> {
    let name = name.trim();
    if !crate::albums::valid_album(name) {
        return Err(ApiError::bad("Invalid album name"));
    }
    Ok(name)
}

fn ensure_directory(app: &App, album: &str) -> ApiResult<()> {
    if !safe_path(&app.data, &["photos", album]).is_ok_and(|path| path.is_dir()) {
        return Err(ApiError::not_found("Album not found"));
    }
    Ok(())
}

fn import_albums(app: &App, db: &Connection) -> ApiResult<()> {
    // Never import a directory being staged for a move, deletion or restore.
    // A later manager listing can retry once the current writer has finished.
    let Ok(_guard) = app.media_lock.try_lock() else {
        return Ok(());
    };
    let tx = db.unchecked_transaction()?;
    if tx
        .prepare("SELECT 1 FROM albums WHERE name <> 'homepage' LIMIT 1")?
        .exists([])?
    {
        return Ok(());
    }
    let photos = safe_path(&app.data, &["photos"])?;
    if !photos.is_dir() {
        return Ok(());
    }
    for entry in fs::read_dir(photos)? {
        let entry = entry?;
        let Ok(name) = entry.file_name().into_string() else {
            continue;
        };
        if !entry.file_type()?.is_dir()
            || !crate::albums::valid_album(&name)
            || crate::albums::reserved(&name)
        {
            continue;
        }
        tx.execute(
            "INSERT INTO albums(name, published, show_on_homepage, downloads_enabled)
                    VALUES (?1, 0, 0, 1) ON CONFLICT(name) DO NOTHING",
            [&name],
        )?;
    }
    tx.commit()?;
    Ok(())
}

/// Used by both the API and the HTML renderer. Public lists never include counts.
pub fn lists(db: &Connection, authenticated: bool) -> ApiResult<Value> {
    let mut albums = rows(db, &format!(
        "SELECT a.name, ({VISIBLE}) AS published, a.show_on_homepage, a.downloads_enabled, a.folder_id,
         CASE WHEN ?1 THEN (SELECT COUNT(*) FROM image_metadata WHERE album = a.name) END AS photoCount
         FROM albums a WHERE a.name <> 'homepage' AND (?1 OR ({VISIBLE}))
         ORDER BY a.sort_order IS NULL, a.sort_order, a.name"
    ), [authenticated])?;
    for album in &mut albums {
        for field in ["published", "show_on_homepage", "downloads_enabled"] {
            album[field] = Value::Bool(album[field] == 1);
        }
        if !authenticated && let Some(map) = album.as_object_mut() {
            map.remove("photoCount");
        }
    }
    let mut folders = rows(
        db,
        "SELECT id, name, published, sort_order, created_at, updated_at
        FROM album_folders WHERE ?1 OR published = 1 ORDER BY sort_order IS NULL, sort_order, name",
        [authenticated],
    )?;
    for folder in &mut folders {
        folder["published"] = Value::Bool(folder["published"] == 1);
    }
    Ok(json!({ "albums": albums, "folders": folders }))
}

async fn albums(
    State(app): State<App>,
    Extension(session): Extension<Session>,
) -> ApiResult<Json<Value>> {
    spawn_blocking(move || {
        let db = app.db()?;
        if session.manager().is_ok() {
            import_albums(&app, &db)?;
        }
        let tx = db.unchecked_transaction()?;
        lists(&tx, session.auth().is_ok()).map(Json)
    })
    .await?
}

fn shuffle(app: &App) -> bool {
    app.config()["branding"]["shuffleHomepage"]
        .as_bool()
        .unwrap_or(true)
}

async fn homepage(State(app): State<App>) -> ApiResult<Json<Value>> {
    spawn_blocking(move || homepage_json(&app.db()?, shuffle(&app)).map(Json)).await?
}

async fn random_photos(State(app): State<App>) -> ApiResult<Json<Value>> {
    spawn_blocking(move || {
        let mut photos = media::homepage_photos(&app.db()?, false)?;
        if shuffle(&app) {
            photos.shuffle(&mut rand::thread_rng());
        }
        Ok(Json(Value::Array(photos)))
    })
    .await?
}

fn is_view(method: &Method, headers: &HeaderMap) -> bool {
    method == Method::GET && !headers.get("x-meta-injection").is_some_and(|v| v == "true")
}

fn record_view(db: &Connection, album: &str) {
    if let Err(error) = db.execute(
        "INSERT INTO album_view_counts (album, view_count, updated_at) VALUES (?1, 1, CURRENT_TIMESTAMP)
         ON CONFLICT(album) DO UPDATE SET view_count = view_count + 1, updated_at = CURRENT_TIMESTAMP",
        [album],
    ) {
        tracing::warn!(%error, "Could not update album view count");
    }
}

fn downloads_enabled(db: &Connection, album: &str) -> ApiResult<bool> {
    db.query_row(
        "SELECT downloads_enabled FROM albums WHERE name = ?1",
        [album],
        |r| r.get(0),
    )
    .optional()?
    .ok_or_else(|| ApiError::not_found("Album not found"))
}

async fn album_data(
    app: App,
    session: Session,
    name: String,
    query: AccessQuery,
    compact: bool,
    count: bool,
) -> ApiResult<Json<Value>> {
    spawn_blocking(move || {
        let album = album_name(&name)?;
        let db = app.db()?;
        // Read access, preferences and photos from a single snapshot. End the
        // read transaction before the independent, best-effort counter write.
        let tx = db.unchecked_transaction()?;
        let downloads = downloads_enabled(&tx, album)?;
        if !access::allowed(&tx, &session, album, query.key.as_deref(), None)? {
            return Err(ApiError::forbidden("Access denied"));
        }
        let published = access::published(&tx, album)?;
        let result = if compact {
            // Private albums fall back to the full response, including the publication flag.
            if !published {
                return Err(ApiError::not_found("Album JSON not found"));
            }
            album_json(&tx, album, downloads)?
        } else {
            ensure_directory(&app, album)?;
            let mut output = json!({"published": published, "downloads_enabled": downloads});
            output["photos"] = media::album_photos(&tx, album, downloads, false)?;
            output
        };
        tx.commit()?;
        if count {
            record_view(&db, album);
        }
        Ok(Json(result))
    })
    .await?
}

async fn compact(
    State(app): State<App>,
    Extension(session): Extension<Session>,
    Path(album): Path<String>,
    Query(query): Query<AccessQuery>,
    method: Method,
    headers: HeaderMap,
) -> ApiResult<Json<Value>> {
    album_data(app, session, album, query, true, is_view(&method, &headers)).await
}

async fn photos(
    State(app): State<App>,
    Extension(session): Extension<Session>,
    Path(album): Path<String>,
    Query(query): Query<AccessQuery>,
    method: Method,
    headers: HeaderMap,
) -> ApiResult<Json<Value>> {
    album_data(
        app,
        session,
        album,
        query,
        false,
        is_view(&method, &headers),
    )
    .await
}

fn shared_data(app: &App, db: &Connection, link: &Value) -> ApiResult<Value> {
    let album = link["album"]
        .as_str()
        .ok_or_else(|| ApiError::not_found("Shared media not found"))?;
    let downloads = downloads_enabled(db, album)?;
    ensure_directory(app, album)?;
    let mut output =
        json!({"album": album, "expiresAt": link["expires_at"], "videoFilename": null});
    // A deleted or moved video must never expand a grant to its album.
    let photos = if !link["video_id"].is_null() {
        let id = link["video_id"]
            .as_i64()
            .ok_or_else(|| ApiError::not_found("Shared video not found"))?;
        let image = row(db, "SELECT album, filename, title, description, media_type, sort_order
                             FROM image_metadata WHERE id = ?1 AND album = ?2 AND media_type = 'video'",
                         (id, album))?.ok_or_else(|| ApiError::not_found("Shared video not found"))?;
        output["videoFilename"] = image["filename"].clone();
        Value::Array(vec![media_response(&image, downloads)])
    } else {
        media::album_photos(db, album, downloads, false)?
    };
    output["photos"] = photos;
    Ok(output)
}

async fn shared(
    State(app): State<App>,
    Path(key): Path<String>,
    method: Method,
    headers: HeaderMap,
) -> ApiResult<Json<Value>> {
    if !access::valid_key(&key) {
        return Err(ApiError::not_found("Invalid share link"));
    }
    let result = spawn_blocking({
        let app = app.clone();
        move || -> ApiResult<(String, Option<Value>)> {
            let db = app.db()?;
            let tx = db.unchecked_transaction()?;
            if let Some(link) = access::share(&tx, &key)? {
                let data = shared_data(&app, &tx, &link)?;
                return Ok((
                    data["album"].as_str().unwrap_or_default().to_owned(),
                    Some(data),
                ));
            }
            // The generic access helper intentionally hides the distinction between
            // invalid and expired links. The dedicated viewer needs an expiry state.
            if let Some(link) = row(
                &tx,
                "SELECT album, expires_at FROM share_links WHERE secret_key = ?1",
                [&key],
            )? && access::expired(&link["expires_at"])
            {
                return Ok((link["album"].as_str().unwrap_or_default().to_owned(), None));
            }
            Err(ApiError::not_found("Share link not found"))
        }
    })
    .await??;
    let (album, data) = result;
    if is_view(&method, &headers) {
        let event = if data.is_some() {
            "shareLinkAccessed"
        } else {
            "shareLinkExpiredAccessed"
        };
        tokio::spawn(async move {
            if let Err(error) = notify::send(&app, event, json!({"albumName": album})).await {
                tracing::warn!(%error, "Share notification failed");
            }
        });
    }
    data.map(Json).ok_or_else(|| {
        ApiError::json(
            StatusCode::GONE,
            json!({"error":"Share link has expired","expired":true}),
        )
    })
}
