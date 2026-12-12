//! Streaming album uploads and video poster management.
//!
//! Keep a new original private until validation succeeds. Only publication,
//! never receipt of a slow multipart body, serializes with other media writes.

mod multipart;
mod posters;
#[cfg(test)]
mod tests;

use crate::{ApiError, ApiResult, App, Session, albums, jobs, notify, photos, safe_path, video};
use axum::{
    Extension, Json, Router,
    extract::{DefaultBodyLimit, Multipart, Path, State},
    http::StatusCode,
    routing::post,
};
use rusqlite::{Connection, OptionalExtension};
use serde_json::{Value, json};
use std::{
    collections::{HashMap, HashSet, VecDeque},
    fs,
    io::ErrorKind,
    path::{Path as FsPath, PathBuf},
    sync::{LazyLock, Mutex},
    time::{Duration, Instant},
};
use tokio::{sync::Semaphore, task::spawn_blocking};

pub fn routes() -> Router<App> {
    Router::new()
        .route(
            "/api/albums/{album}/upload",
            post(upload).layer(DefaultBodyLimit::disable()),
        )
        .route("/api/albums/{album}/optimize", post(optimize))
        .route(
            "/api/albums/{album}/video/{filename}/upload-thumbnail",
            post(posters::custom).layer(DefaultBodyLimit::max(64 * 1024 * 1024)),
        )
        .route(
            "/api/albums/{album}/video/{filename}/update-thumbnail",
            post(posters::select),
        )
}

// Bound concurrent decoding and probing independently of long-running queued jobs.
static VALIDATORS: Semaphore = Semaphore::const_new(2);

#[derive(Debug, PartialEq)]
struct Album {
    id: i64,
    published: bool,
    directory: PathBuf,
}

fn album_info(app: &App, db: &Connection, name: &str) -> ApiResult<Album> {
    if !albums::valid_album(name) {
        return Err(ApiError::bad("Invalid album name"));
    }
    let directory = safe_path(&app.data, &["photos", name])?;
    let album = db
        .query_row(
            "SELECT id,published FROM albums WHERE name=?1",
            [name],
            |row| {
                Ok(Album {
                    id: row.get(0)?,
                    published: row.get(1)?,
                    directory,
                })
            },
        )
        .optional()?;
    album
        .filter(|album| album.directory.is_dir())
        .ok_or_else(|| ApiError::not_found("Album not found"))
}

/// Upload names are normalized once. Existing files are always looked up by exact name.
fn normalized_name(name: &str) -> ApiResult<String> {
    let invalid = || ApiError::bad("Invalid upload filename");
    if name.contains("..") || name.contains(['/', '\\']) || name.chars().any(char::is_control) {
        return Err(invalid());
    }
    let (stem, extension) = name.rsplit_once('.').ok_or_else(invalid)?;
    if !matches!(
        extension.to_ascii_lowercase().as_str(),
        "jpg" | "jpeg" | "png" | "gif" | "webp"
    ) && !albums::is_video(name)
    {
        return Err(invalid());
    }
    let mut words = String::new();
    for ch in stem.chars() {
        match ch {
            '&' | ',' => words.push_str(" and "),
            '-' | '_' | ' ' => words.push(' '),
            ch if ch.is_ascii_alphanumeric() => words.push(ch),
            _ => {}
        }
    }
    let mut stem = String::new();
    for word in words.split_ascii_whitespace() {
        if !stem.is_empty() {
            stem.push(' ');
        }
        stem.push_str(&word[..1].to_ascii_uppercase());
        stem.push_str(&word[1..].to_ascii_lowercase());
    }
    if stem.is_empty() {
        return Err(invalid());
    }
    stem.truncate(230);
    Ok(format!(
        "{}.{}",
        stem.trim_end(),
        extension.to_ascii_lowercase()
    ))
}

/// A video and a same-stem JPG would otherwise overwrite each other's poster.
/// Reserve names in both SQLite and the album directory, including media still
/// being processed. The final link is atomic and can never replace an original.
fn publish(
    db: &Connection,
    album: &str,
    directory: &FsPath,
    staged: &FsPath,
    preferred: &str,
) -> ApiResult<String> {
    if !crate::valid_name(preferred)
        || (!photos::is_image(preferred) && !albums::is_video(preferred))
    {
        return Err(ApiError::bad("Invalid filename"));
    }
    let mut reserved = HashSet::new();
    let mut reserve = |name: &str| {
        reserved.insert(name.to_ascii_lowercase());
        if let Some(key) = albums::poster_key(name) {
            reserved.insert(key);
        }
    };
    for entry in fs::read_dir(directory)? {
        reserve(&entry?.file_name().to_string_lossy());
    }
    let mut query = db.prepare("SELECT filename FROM image_metadata WHERE album=?1")?;
    for name in query.query_map([album], |row| row.get::<_, String>(0))? {
        reserve(&name?);
    }
    let (stem, ext) = preferred
        .rsplit_once('.')
        .ok_or_else(|| ApiError::bad("Invalid filename"))?;
    for number in 1u32.. {
        let name = if number == 1 {
            preferred.to_owned()
        } else {
            format!("{stem} {number}.{ext}")
        };
        if reserved.contains(&name.to_ascii_lowercase())
            || albums::poster_key(&name).is_some_and(|key| reserved.contains(&key))
        {
            continue;
        }
        let dest = safe_path(directory, &[&name])?;
        match fs::hard_link(staged, dest) {
            Ok(()) => return Ok(name),
            Err(err) if err.kind() == ErrorKind::AlreadyExists => continue,
            Err(err) => return Err(err.into()),
        }
    }
    Err(ApiError::conflict("No available filename"))
}

async fn upload(
    State(app): State<App>,
    Extension(session): Extension<Session>,
    Path(album): Path<String>,
    form: Multipart,
) -> ApiResult<Json<Value>> {
    let uploader = session.manager()?;
    let uploaded_by = uploader.name.as_ref().unwrap_or(&uploader.email).clone();
    let before = album_info(&app, &app.db()?, &album)?;
    let incoming = multipart::read(&app.data, form, false).await?;
    let is_video = albums::is_video(&incoming.filename);
    {
        let permit = VALIDATORS
            .acquire()
            .await
            .map_err(|_| ApiError::internal("Upload unavailable"))?;
        if is_video {
            video::probe(incoming.file.path())
                .await
                .map_err(|_| ApiError::bad("Invalid video"))?;
        } else {
            let staged = incoming.file.path().to_owned();
            let filename = incoming.filename.clone();
            spawn_blocking(move || {
                let _permit = permit;
                multipart::validate_image(&staged, &filename)
            })
            .await??;
        }
    }

    let worker = app.clone();
    let album_name = album.clone();
    let album_id = before.id;
    let guard = app.media_lock.clone().lock_owned().await;
    let (filename, job_id) = spawn_blocking(move || -> ApiResult<_> {
        let _guard = guard;
        if !session.active_manager() {
            return Err(ApiError::unauthorized("Session expired"));
        }
        let db = worker.db()?;
        let current = album_info(&worker, &db, &album_name)?;
        if current != before {
            return Err(ApiError::conflict("Album changed during upload"));
        }
        // Check the derivative parents before committing the original.
        for variant in ["thumbnail", "modal", "download"] {
            safe_path(&worker.data, &["optimized", variant, &album_name])?;
        }
        if is_video {
            safe_path(&worker.data, &["video", &album_name])?;
        }
        let filename = publish(
            &db,
            &album_name,
            &current.directory,
            incoming.file.path(),
            &incoming.filename,
        )?;
        let job_id = jobs::queue_upload(
            &worker,
            &album_name,
            &filename,
            is_video,
            &incoming.language,
        )
        .inspect_err(|_| {
            if let Err(err) = fs::remove_file(current.directory.join(&filename)) {
                tracing::error!(%err, "Could not roll back unqueued upload");
            }
        })?;
        Ok((filename, job_id))
    })
    .await??;

    if !is_video && reaches_threshold(&app.data, album_id) {
        let details = json!({
            "albumName": album,
            "uploadedBy": uploaded_by,
            "photoCount": LARGE_BATCH,
        });
        tokio::spawn(async move {
            if notify::send(&app, "largePhotoUpload", details)
                .await
                .is_err()
            {
                tracing::warn!("Could not send large upload notification");
            }
        });
    }
    Ok(Json(json!({
        "success": true, "filename": filename,
        "mediaType": if is_video { "video" } else { "photo" },
        "jobId": job_id,
    })))
}

const LARGE_BATCH: usize = 50;
const WINDOW: Duration = Duration::from_secs(5 * 60);

#[derive(Default)]
struct Batch {
    times: VecDeque<Instant>,
    notified: bool,
}

impl Batch {
    fn record(&mut self, now: Instant) -> bool {
        while self
            .times
            .front()
            .is_some_and(|t| now.duration_since(*t) >= WINDOW)
        {
            self.times.pop_front();
        }
        if self.times.is_empty() {
            self.notified = false;
        }
        self.times.push_back(now);
        if self.times.len() > LARGE_BATCH {
            self.times.pop_front();
        }
        if !self.notified && self.times.len() == LARGE_BATCH {
            self.notified = true;
            return true;
        }
        false
    }
}

fn reaches_threshold(data: &FsPath, id: i64) -> bool {
    type Batches = HashMap<(PathBuf, i64), Batch>;
    static BATCHES: LazyLock<Mutex<Batches>> = LazyLock::new(Mutex::default);
    let mut batches = BATCHES.lock().unwrap_or_else(|err| err.into_inner());
    let now = Instant::now();
    batches.retain(|_, b| {
        b.times
            .back()
            .is_some_and(|t| now.duration_since(*t) < WINDOW)
    });
    batches
        .entry((data.to_path_buf(), id))
        .or_default()
        .record(now)
}

async fn optimize(
    State(app): State<App>,
    Extension(session): Extension<Session>,
    Path(album): Path<String>,
) -> ApiResult<Json<Value>> {
    session.admin()?;
    album_info(&app, &app.db()?, &album)?;
    static OPTIMIZER: Semaphore = Semaphore::const_new(1);
    let permit = OPTIMIZER
        .try_acquire()
        .map_err(|_| ApiError::new(StatusCode::CONFLICT, "Album optimization already running"))?;
    tokio::spawn(async move {
        let _permit = permit;
        match photos::optimize_all(&app, Some(&album), false, None, |_, _, _| {}).await {
            Ok(_) => {
                if crate::static_json::generate(&app).await.is_err() {
                    tracing::warn!("Static refresh failed after album optimization");
                }
            }
            Err(_) => tracing::warn!("Album optimization failed"),
        }
    });
    Ok(Json(
        json!({"success": true, "message": "Optimization started in background"}),
    ))
}
