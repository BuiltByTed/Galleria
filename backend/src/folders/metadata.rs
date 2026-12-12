//! Metadata can expose private titles and descriptions, so each read uses
//! the same access checks as the underlying media, without shared caching.
use super::Response;
use crate::albums::write;
use crate::{ApiError, ApiResult, App, Session, access, row, rows, safe_path, valid_name};
use axum::{
    Extension, Json, Router,
    extract::{Path, Query, State},
    http::{HeaderValue, header::CACHE_CONTROL},
    middleware::map_response,
    routing::{get, post},
};
use rusqlite::{Connection, TransactionBehavior, params};
use serde::Deserialize;
use serde_json::{Value, json};

pub(super) fn routes() -> Router<App> {
    Router::new()
        .route("/api/image-metadata", post(create))
        .route("/api/image-metadata/all", get(all))
        .route(
            "/api/image-metadata/{album}/{filename}",
            get(read).put(update).delete(remove),
        )
        .layer(map_response(
            |mut response: axum::response::Response| async move {
                response
                    .headers_mut()
                    .insert(CACHE_CONTROL, HeaderValue::from_static("private, no-store"));
                response
            },
        ))
}

#[derive(Deserialize)]
struct AccessQuery {
    key: Option<String>,
}

fn all_visible(db: &Connection, authenticated: bool, key: Option<&str>) -> ApiResult<Vec<Value>> {
    if authenticated {
        return rows(
            db,
            "SELECT * FROM image_metadata ORDER BY album, filename",
            [],
        );
    }
    let share = key.map(|k| access::share(db, k)).transpose()?.flatten();
    // A video-only link never grants enumeration of an album or its siblings.
    let shared = share
        .as_ref()
        .filter(|link| link.get("video_id").is_some_and(Value::is_null))
        .and_then(|link| link["album"].as_str());
    rows(
        db,
        "SELECT m.* FROM image_metadata m JOIN albums a ON a.name = m.album
        LEFT JOIN album_folders f ON f.id = a.folder_id
        WHERE a.name = ? OR (a.published = 1 AND (a.folder_id IS NULL OR f.published = 1))
        ORDER BY m.album, m.filename",
        [shared],
    )
}

async fn all(
    State(app): State<App>,
    Extension(session): Extension<Session>,
    Query(query): Query<AccessQuery>,
) -> Response {
    let authenticated = session.auth().is_ok();
    tokio::task::spawn_blocking(move || {
        let mut db = app.db()?;
        let tx = db.transaction()?;
        let data = all_visible(&tx, authenticated, query.key.as_deref())?;
        Ok(Json(Value::Array(data)))
    })
    .await?
}

fn album_exists(db: &Connection, name: &str) -> ApiResult<bool> {
    Ok(db.query_row(
        "SELECT EXISTS(SELECT 1 FROM albums WHERE name = ?)",
        [name],
        |r| r.get(0),
    )?)
}

async fn read(
    State(app): State<App>,
    Extension(session): Extension<Session>,
    Path((first, second)): Path<(String, String)>,
    Query(query): Query<AccessQuery>,
) -> Response {
    // GET /album/{name} precedes GET /{album}/{filename}. Keeping these together
    // also allows PUT and DELETE to target media in a literal album named "album".
    let (album, filename) = if first == "album" {
        (second.as_str(), None)
    } else {
        (first.as_str(), Some(second.as_str()))
    };
    let mut db = app.db()?;
    let tx = db.transaction()?;
    if !album_exists(&tx, album)? {
        return Err(ApiError::not_found("Album not found"));
    }
    if !access::allowed(
        &tx,
        &session,
        album,
        query.key.as_deref(),
        filename.map(access::Media::Video),
    )? {
        return Err(ApiError::forbidden("Access denied"));
    }
    if let Some(filename) = filename {
        return Ok(Json(
            row(
                &tx,
                "SELECT * FROM image_metadata WHERE album = ? AND filename = ?",
                [album, filename],
            )?
            .ok_or_else(|| ApiError::not_found("Metadata not found"))?,
        ));
    }
    Ok(Json(Value::Array(rows(
        &tx,
        "SELECT * FROM image_metadata WHERE album = ?
        ORDER BY sort_order IS NULL, sort_order, filename",
        [album],
    )?)))
}

async fn create(
    State(app): State<App>,
    Extension(session): Extension<Session>,
    Json(input): Json<Value>,
) -> Response {
    session.manager()?;
    let album = input["album"].as_str().unwrap_or_default().to_owned();
    let filename = input["filename"].as_str().unwrap_or_default().to_owned();
    save(&app, album, filename, input, true).await
}

async fn update(
    State(app): State<App>,
    Extension(session): Extension<Session>,
    Path((album, filename)): Path<(String, String)>,
    Json(input): Json<Value>,
) -> Response {
    session.manager()?;
    save(&app, album, filename, input, false).await
}

async fn save(
    app: &App,
    album: String,
    filename: String,
    input: Value,
    creating: bool,
) -> Response {
    write(app, move |app, db| {
        write_metadata(app, db, &album, &filename, &input, creating)
    })
    .await?;
    let message = if creating {
        "Metadata saved successfully"
    } else {
        "Metadata updated successfully"
    };
    Ok(Json(json!({"success": true, "message": message})))
}

pub(super) fn write_metadata(
    app: &App,
    db: &mut Connection,
    album: &str,
    filename: &str,
    input: &Value,
    creating: bool,
) -> ApiResult<()> {
    let invalid = || ApiError::bad("Invalid media or metadata fields");
    if !valid_name(album)
        || !valid_name(filename)
        || (input.get("title").is_none() && input.get("description").is_none())
    {
        return Err(invalid());
    }
    let field = |key: &str| -> ApiResult<Option<&str>> {
        match &input[key] {
            Value::Null => Ok(None),
            Value::String(s) => Ok((!s.is_empty()).then_some(s)),
            _ => Err(invalid()),
        }
    };
    let title = field("title")?;
    let description = field("description")?;
    let tx = db.transaction_with_behavior(TransactionBehavior::Immediate)?;
    // Preserve omitted fields and all existing IDs, share links and sort data.
    // Explicit null and the empty string each clear the supplied field.
    let updated = tx.execute(
        "UPDATE image_metadata SET
        title = CASE WHEN ? THEN ? ELSE title END,
        description = CASE WHEN ? THEN ? ELSE description END,
        updated_at = CURRENT_TIMESTAMP WHERE album = ? AND filename = ?",
        params![
            input.get("title").is_some(),
            title,
            input.get("description").is_some(),
            description,
            album,
            filename
        ],
    )?;
    if updated == 0 {
        if !creating {
            return Err(ApiError::not_found("Metadata not found"));
        }
        let missing = || ApiError::not_found("Media not found");
        let kind = match filename
            .rsplit_once('.')
            .map(|(_, ext)| ext.to_ascii_lowercase())
            .as_deref()
        {
            Some("jpeg" | "jpg" | "gif" | "png") => "photo",
            Some("mp4" | "mov" | "avi" | "mkv" | "webm") => "video",
            _ => return Err(missing()),
        };
        if !album_exists(&tx, album)?
            || !safe_path(&app.data, &["photos", album, filename]).is_ok_and(|path| path.is_file())
        {
            return Err(missing());
        }
        tx.execute(
            "INSERT INTO image_metadata(album, filename, title, description, media_type)
            VALUES(?, ?, ?, ?, ?)",
            params![album, filename, title, description, kind],
        )?;
    }
    tx.commit()?;
    Ok(())
}

async fn remove(
    State(app): State<App>,
    Extension(session): Extension<Session>,
    Path((album, filename)): Path<(String, String)>,
) -> Response {
    session.manager()?;
    write(&app, move |_, db| {
        if db.execute(
            "DELETE FROM image_metadata WHERE album = ? AND filename = ?",
            [album, filename],
        )? == 0
        {
            return Err(ApiError::not_found("Metadata not found"));
        }
        Ok(())
    })
    .await?;
    Ok(Json(
        json!({"success": true, "message": "Metadata deleted successfully"}),
    ))
}
