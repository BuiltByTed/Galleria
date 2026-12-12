//! Album links, single-video links and their social previews.
use crate::{
    ApiError, ApiResult, App, Session, access, notify, random_hex, row, rows, trackers, valid_name,
};
use axum::{
    Extension, Json, Router,
    extract::{Path, Query, State},
    http::{HeaderValue, StatusCode, header::CACHE_CONTROL},
    middleware::map_response,
    response::Response,
    routing::{delete, get, post},
};
use chrono::{DateTime, Datelike, SecondsFormat, TimeDelta, Utc};
use rusqlite::{Connection, OptionalExtension, TransactionBehavior, params};
use serde::Deserialize;
use serde_json::{Value, json};

mod preview;
#[cfg(test)]
mod tests;

type Reply = ApiResult<Json<Value>>;

fn notify_event(app: App, event: &'static str, details: Value) {
    tokio::spawn(async move {
        if let Err(error) = notify::send(&app, event, details).await {
            tracing::warn!(%error, event, "Share notification failed");
        }
    });
}

pub fn routes() -> Router<App> {
    Router::new()
        .route("/api/share-links/create", post(create))
        .route("/api/share-links/validate/{secretKey}", get(validate))
        .route(
            "/api/share-links/album/{album}",
            get(list).delete(revoke_album),
        )
        .route("/api/share-links/{id}", delete(revoke))
        .route("/api/preview-grid/album/{albumName}", get(preview::album))
        .route("/api/preview-grid/homepage", get(preview::homepage))
        .route("/api/preview-grid/shared/{secretKey}", get(preview::shared))
        .layer(map_response(|mut response: Response| async move {
            response
                .headers_mut()
                .insert(CACHE_CONTROL, HeaderValue::from_static("private, no-store"));
            response
        }))
}

fn album_name(raw: &str) -> ApiResult<&str> {
    let name = raw.trim_matches(' ');
    if !crate::albums::valid_album(name) {
        return Err(ApiError::bad("Invalid album name"));
    }
    Ok(name)
}

fn album_exists(db: &Connection, album: &str) -> ApiResult<bool> {
    Ok(db
        .prepare_cached("SELECT 1 FROM albums WHERE name = ?")?
        .exists([album])?)
}

// Only an omitted videoFilename means album-wide access. JSON null, a bad
// filename or a reference to a photo must never mint an album-wide token.
fn video_id(db: &Connection, album: &str, filename: Option<&str>) -> ApiResult<Option<i64>> {
    let Some(filename) = filename else {
        return Ok(None);
    };
    if !valid_name(filename) {
        return Err(ApiError::bad("Invalid video filename"));
    }
    let id = db.query_row(
        "SELECT id FROM image_metadata WHERE album = ? AND filename = ? AND media_type = 'video'",
        [album, filename], |row| row.get::<_, i64>(0)
    ).optional()?.ok_or_else(|| ApiError::not_found("Video not found"))?;
    Ok(Some(id))
}

fn expires_at(minutes: &Value, now: DateTime<Utc>) -> ApiResult<Option<String>> {
    if minutes.is_null() {
        return Ok(None);
    }
    let expires = minutes
        .as_f64()
        .filter(|n| *n >= 1.0 && n.fract() == 0.0)
        .and_then(|n| TimeDelta::try_minutes(n as i64))
        .and_then(|delta| now.checked_add_signed(delta))
        // Both the access checker and SQLite scheduler require four-digit years.
        .filter(|expires| expires.year() <= 9999)
        .ok_or_else(|| ApiError::bad("Invalid link lifetime"))?;
    Ok(Some(expires.to_rfc3339_opts(SecondsFormat::Millis, true)))
}

fn link_json(link: &Value, filename: Option<&str>) -> Value {
    json!({
        "id": link["id"], "album": link["album"], "videoFilename": filename,
        "secretKey": link["secret_key"], "expiresAt": link["expires_at"],
        "createdAt": link["created_at"]
    })
}

fn create_link(db: &mut Connection, body: &Value) -> ApiResult<Value> {
    let album = match body.get("album") {
        None | Some(Value::Null) => return Err(ApiError::bad("Album name is required")),
        Some(Value::String(name)) if name.is_empty() => {
            return Err(ApiError::bad("Album name is required"));
        }
        Some(value) => album_name(value.as_str().unwrap_or_default())?,
    };
    let filename = body
        .get("videoFilename")
        .map(|s| {
            s.as_str()
                .ok_or_else(|| ApiError::bad("Invalid video filename"))
        })
        .transpose()?;
    // Resolve video identity and create its link in the same write transaction.
    let tx = db.transaction_with_behavior(TransactionBehavior::Immediate)?;
    if !album_exists(&tx, album)? {
        return Err(ApiError::not_found("Album not found"));
    }
    let video = video_id(&tx, album, filename)?;
    let expires = expires_at(&body["expirationMinutes"], Utc::now())?;
    let link = tx.query_row(
        "INSERT INTO share_links (album, secret_key, expires_at, video_id)
         VALUES (?1, ?2, ?3, ?4) RETURNING *",
        params![album, random_hex(32), expires, video],
        crate::row_json,
    )?;
    tx.commit()?;
    Ok(link_json(&link, filename))
}

async fn create(
    State(app): State<App>,
    Extension(session): Extension<Session>,
    Json(body): Json<Value>,
) -> Reply {
    let user = session.manager()?;
    let link = create_link(&mut app.db()?, &body)?;
    if !link["expiresAt"].is_null() {
        trackers::shares_changed();
    }
    let creator = user
        .name
        .as_deref()
        .filter(|name| !name.is_empty())
        .unwrap_or(&user.email);
    let variables = json!({"createdBy": creator, "albumName": link["album"]});
    notify_event(app, "shareLinkCreated", variables);
    Ok(Json(json!({"success": true, "shareLink": link})))
}

// access::share checks the album and scoped video. The fallback query is
// diagnostic only, so an expired or stale link can never grant access.
fn live_link(db: &Connection, key: &str) -> ApiResult<Value> {
    if let Some(link) = access::share(db, key)? {
        return Ok(link);
    }
    if let Some(link) = row(
        db,
        "SELECT expires_at, video_id FROM share_links WHERE secret_key = ?",
        [key],
    )? {
        if access::expired(&link["expires_at"]) {
            return Err(ApiError::new(StatusCode::GONE, "Share link has expired"));
        }
        if !link["video_id"].is_null() {
            return Err(ApiError::not_found("Video not found"));
        }
    }
    Err(ApiError::not_found("Share link not found"))
}

fn validation(db: &Connection, key: &str) -> ApiResult<Value> {
    if !access::valid_key(key) {
        return Err(ApiError::bad("Invalid secret key format"));
    }
    let link = live_link(db, key)?;
    Ok(json!({
        "valid": true, "videoFilename": link["video_filename"],
        "album": link["album"], "expiresAt": link["expires_at"]
    }))
}

async fn validate(State(app): State<App>, Path(key): Path<String>) -> Reply {
    app.db()
        .and_then(|db| validation(&db, &key))
        .map(Json)
        .map_err(|mut error| {
            error.body["valid"] = json!(false);
            if error.status == StatusCode::GONE {
                error.body["expired"] = json!(true);
            }
            error
        })
}

#[derive(Deserialize)]
struct Scope {
    #[serde(rename = "videoFilename")]
    filename: Option<String>,
}

fn list_links(db: &Connection, album: &str, filename: Option<&str>) -> ApiResult<Value> {
    let album = album_name(album)?;
    let video = video_id(db, album, filename)?;
    let links = rows(db,
        "SELECT * FROM share_links WHERE album = ? AND video_id IS ? ORDER BY created_at DESC, id DESC",
        params![album, video]
    )?.into_iter().map(|link| {
        let mut value = link_json(&link, filename);
        value["expired"] = json!(access::expired(&link["expires_at"]));
        value
    }).collect::<Vec<_>>();
    Ok(json!({"success": true, "videoFilename": filename, "shareLinks": links}))
}

async fn list(
    State(app): State<App>,
    Extension(session): Extension<Session>,
    Path(album): Path<String>,
    Query(scope): Query<Scope>,
) -> Reply {
    session.manager()?;
    Ok(Json(list_links(
        &app.db()?,
        &album,
        scope.filename.as_deref(),
    )?))
}

async fn revoke_album(
    State(app): State<App>,
    Extension(session): Extension<Session>,
    Path(album): Path<String>,
) -> Reply {
    session.manager()?;
    let count = app.db()?.execute(
        "DELETE FROM share_links WHERE album = ?",
        [album_name(&album)?],
    )?;
    if count > 0 {
        trackers::shares_changed();
    }
    Ok(Json(json!({"success": true, "deletedCount": count})))
}

fn revoke_link(db: &Connection, raw: &str) -> ApiResult<i64> {
    let id = raw
        .parse::<i64>()
        .ok()
        .filter(|id| (1..=9_007_199_254_740_991).contains(id) && id.to_string() == raw)
        .ok_or_else(|| ApiError::bad("Invalid share link id"))?;
    if db.execute("DELETE FROM share_links WHERE id = ?", [id])? == 0 {
        return Err(ApiError::not_found("Share link not found"));
    }
    Ok(id)
}

async fn revoke(
    State(app): State<App>,
    Extension(session): Extension<Session>,
    Path(raw): Path<String>,
) -> Reply {
    session.manager()?;
    let id = revoke_link(&app.db()?, &raw)?;
    trackers::shares_changed();
    Ok(Json(json!({"success": true, "deletedId": id})))
}
