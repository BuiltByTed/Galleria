use super::{Media, MediaQuery, album_state, files, permits_share};
use crate::{ApiError, ApiResult, App, Session, safe_path, valid_name};
use axum::{
    Extension, Json,
    body::Body,
    extract::{Path, Query, State},
    http::{HeaderMap, Method, header},
    response::{IntoResponse, Response},
};
use serde::Deserialize;
use serde_json::json;
use std::{io::Read, path::PathBuf};
use tokio::task::spawn_blocking;

const RESOLUTIONS: [&str; 4] = ["240p", "360p", "720p", "1080p"];

#[derive(Deserialize)]
pub(super) struct VideoPath {
    album: String,
    filename: String,
    resolution: Option<String>,
    resource: String,
}

impl VideoPath {
    fn file(&self, app: &App, resolution: Option<&str>, name: &str) -> ApiResult<PathBuf> {
        let mut parts = vec!["video", &self.album, &self.filename];
        if let Some(resolution) = resolution {
            parts.push(resolution);
        }
        parts.push(name);
        safe_path(&app.data, &parts)
    }
}

fn segment(name: &str) -> bool {
    name.strip_prefix("segment")
        .and_then(|tail| tail.strip_suffix(".ts"))
        .is_some_and(|digits| !digits.is_empty() && digits.bytes().all(|ch| ch.is_ascii_digit()))
}

/// Native HLS clients do not inherit the master's query string on later
/// requests. Forward keys only to paths produced by Galleria's transcoder.
fn sign_playlist(content: &str, key: &str) -> String {
    let mut output = String::with_capacity(content.len());
    for line in content.split_inclusive('\n') {
        let uri = line.trim();
        if segment(uri)
            || uri
                .strip_suffix("/playlist.m3u8")
                .is_some_and(|tier| RESOLUTIONS.contains(&tier))
        {
            output.push_str(uri);
            output.push_str("?key=");
            output.push_str(key);
            if line.ends_with('\n') {
                output.push('\n');
            }
        } else {
            output.push_str(line);
        }
    }
    output
}

fn playlist(file: &std::path::Path, key: &str, method: &Method) -> ApiResult<Response> {
    // Avoid allocating an unbounded buffer for a corrupt generated playlist.
    const MAX_PLAYLIST: u64 = 8 * 1024 * 1024;
    let mut content = String::new();
    let bytes = files::open(file)?
        .take(MAX_PLAYLIST + 1)
        .read_to_string(&mut content)?;
    if bytes as u64 > MAX_PLAYLIST {
        return Err(ApiError::internal("Invalid playlist size"));
    }
    let playlist = sign_playlist(&content, key);
    Response::builder()
        .header(header::CACHE_CONTROL, files::NO_STORE)
        .header(header::CONTENT_TYPE, "application/vnd.apple.mpegurl")
        .header(header::CONTENT_LENGTH, playlist.len())
        .body(if *method == Method::HEAD {
            Body::empty()
        } else {
            Body::from(playlist)
        })
        .map_err(|_| ApiError::internal("Invalid playlist headers"))
}

pub(super) async fn serve(
    State(app): State<App>,
    Extension(session): Extension<Session>,
    Path(path): Path<VideoPath>,
    Query(query): Query<MediaQuery>,
    method: Method,
    headers: HeaderMap,
) -> ApiResult<Response> {
    spawn_blocking(move || video_response(&app, &session, &path, &query, &method, &headers)).await?
}

fn video_response(
    app: &App,
    session: &Session,
    path: &VideoPath,
    query: &MediaQuery,
    method: &Method,
    headers: &HeaderMap,
) -> ApiResult<Response> {
    let resolution = path.resolution.as_deref();
    let resource = path.resource.as_str();
    if !valid_name(&path.album) || !valid_name(&path.filename) {
        return Err(ApiError::bad("Invalid path parameters"));
    }
    match (resolution, resource) {
        (None, "original.mp4") => {
            session.manager()?;
        }
        (None, "master.m3u8" | "resolutions") => {}
        (Some(tier), _) if !RESOLUTIONS.contains(&tier) => {
            return Err(ApiError::bad("Invalid resolution"));
        }
        (Some(_), "playlist.m3u8") => {}
        (Some(_), name) if segment(name) => {}
        (Some(_), _) => return Err(ApiError::bad("Invalid video segment")),
        _ => return Err(ApiError::not_found("Video not found")),
    }

    // Restrict access to indexed movies even when stale files exist on disk.
    let key = {
        let db = app.db()?;
        let album =
            album_state(&db, &path.album)?.ok_or_else(|| ApiError::not_found("Video not found"))?;
        let key = query.key.as_deref();
        let shared = permits_share(&db, &path.album, key, Some(Media::Video(&path.filename)))?;
        if !album.public && session.auth().is_err() && !shared {
            return Err(ApiError::forbidden("Access denied"));
        }
        let indexed = db.prepare(
            "SELECT 1 FROM image_metadata WHERE album = ?1 AND filename = ?2 AND media_type = 'video'"
        )?.exists([&path.album, &path.filename])?;
        if !indexed {
            return Err(ApiError::not_found("Video not found"));
        }
        key.filter(|_| shared)
    };

    if resource == "resolutions" {
        if !path.file(app, None, "master.m3u8")?.is_file() {
            return Err(ApiError::not_found("Video not found"));
        }
        let mut tiers = Vec::new();
        for tier in RESOLUTIONS {
            if path.file(app, Some(tier), "playlist.m3u8")?.is_file() {
                tiers.push(tier);
            }
        }
        if tiers.is_empty() {
            return Err(ApiError::not_found("No video resolutions available"));
        }
        let data = json!({"album": path.album, "filename": path.filename, "resolutions": tiers});
        return Ok(([(header::CACHE_CONTROL, files::NO_STORE)], Json(data)).into_response());
    }

    let file = path.file(app, resolution, resource)?;
    if let Some(key) = key
        && resource.ends_with(".m3u8")
    {
        return playlist(&file, key, method);
    }
    files::serve(&file, method, headers, files::NO_STORE)
}
