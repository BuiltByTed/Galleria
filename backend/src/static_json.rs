//! Private, regenerable album exports. Public requests always use live
//! visibility checks, even if the last export predates a publication change.
use crate::{ApiError, ApiResult, App, RequestInfo, Session, albums, encoded, gallery, safe_path};
use axum::{
    Extension, Json, Router,
    extract::State,
    http::{StatusCode, header},
    response::{IntoResponse, Response},
    routing::{get, post},
};
use chrono::{SecondsFormat, Utc};
use rusqlite::Connection;
use serde::Serialize;
use serde_json::{Value, json};
use std::{
    collections::HashSet,
    fs,
    io::{BufWriter, ErrorKind, Write},
    path::{Path, PathBuf},
    time::Instant,
};
use tokio::{sync::Mutex, task::spawn_blocking};

#[cfg(test)]
mod tests;

const EXPORT_DIR: &str = "albums-data";
const INDEXES: [&str; 3] = ["homepage.json", "albums-list.json", "_metadata.json"];

pub fn routes() -> Router<App> {
    Router::new()
        .route("/api/static-json/generate", post(admin_export))
        .route("/api/static-json/regenerate", post(manager_export))
        .route("/api/static-json/status", get(status))
        .route("/sitemap.xml", get(sitemap))
        .route("/robots.txt", get(robots))
}

fn public_albums(db: &Connection) -> ApiResult<Vec<(String, bool)>> {
    let mut stmt = db.prepare(&format!(
        "SELECT a.name, a.downloads_enabled FROM albums a WHERE {}
         ORDER BY a.sort_order IS NULL, a.sort_order, a.name",
        gallery::VISIBLE,
    ))?;
    let mut albums = Vec::new();
    for item in stmt.query_map([], |row| {
        Ok((row.get::<_, String>(0)?, row.get::<_, bool>(1)?))
    })? {
        let (name, downloads) = item?;
        if albums::valid_album(&name) && !albums::reserved(&name) {
            albums.push((name, downloads));
        }
    }
    Ok(albums)
}

fn stage(dir: &Path, name: &str, value: &impl Serialize) -> ApiResult<()> {
    let mut out = BufWriter::new(fs::File::create_new(dir.join(name))?);
    serde_json::to_writer(&mut out, value)?;
    out.flush()?;
    Ok(())
}

fn publish(db: &mut Connection, data: &Path, shuffle: bool) -> ApiResult<usize> {
    let dir = safe_path(data, &[EXPORT_DIR])?;
    fs::create_dir_all(&dir)?;
    // The standalone CLI and the web process can refresh the same library.
    // Lock before taking the snapshot so that an older pass can't finish last.
    let lock = fs::OpenOptions::new()
        .write(true)
        .create(true)
        .truncate(false)
        .open(safe_path(&dir, &[".export.lock"])?)?;
    lock.lock()?;
    let staged = tempfile::tempdir_in(&dir)?;

    // A single read transaction ties each album's permissions and media to
    // the same snapshot. Never hold a collection of open album files.
    let tx = db.transaction()?;
    let albums = public_albums(&tx)?;
    let names: Vec<&str> = albums.iter().map(|(name, _)| name.as_str()).collect();
    let current: HashSet<&str> = names.iter().copied().collect();
    for (name, downloads) in &albums {
        let photos = gallery::album_json(&tx, name, *downloads)?;
        stage(staged.path(), &format!("{name}.json"), &photos)?;
    }
    let mut homepage = gallery::homepage_json(&tx, shuffle)?;
    tx.commit()?;

    // Legacy databases may have albums with unsafe or reserved names. A
    // homepage row has its album in slot 2, unlike a single-album row.
    if let Some(photos) = homepage["photos"].as_array_mut() {
        photos.retain(|photo| {
            photo[2]
                .as_str()
                .is_some_and(|album| current.contains(album))
        });
    }
    stage(staged.path(), INDEXES[0], &homepage)?;
    stage(staged.path(), INDEXES[1], &names)?;
    stage(
        staged.path(),
        INDEXES[2],
        &json!({
            "generatedAt": Utc::now().to_rfc3339_opts(SecondsFormat::Millis, true),
            "albumCount": names.len(),
            "albums": names,
        }),
    )?;

    // Stage first, then publish complete files with atomic replacements.
    // Never follow a destination symlink, and publish the status marker last.
    for entry in fs::read_dir(&dir)? {
        let entry = entry?;
        let filename = entry.file_name();
        if let Some(file) = filename.to_str()
            && let Some(name) = file.strip_suffix(".json")
            && !INDEXES.contains(&file)
            && !current.contains(name)
            && !entry.file_type()?.is_dir()
        {
            fs::remove_file(entry.path())?;
        }
    }
    for name in &names {
        let file = format!("{name}.json");
        fs::rename(staged.path().join(&file), dir.join(&file))?;
    }
    for file in INDEXES {
        fs::rename(staged.path().join(file), dir.join(file))?;
    }
    Ok(names.len())
}

struct Export {
    data: PathBuf,
    started: Instant,
    count: usize,
}

// Each upload can request a refresh. One fresh pass covers all requests
// queued before that pass starts. This lock is independent of media_lock:
// mutation handlers can await us safely while holding their write guard.
static LAST_EXPORT: Mutex<Option<Export>> = Mutex::const_new(None);

async fn refresh(app: &App) -> ApiResult<usize> {
    let requested = Instant::now();
    let mut previous = LAST_EXPORT.lock().await;
    if let Some(export) = previous.as_ref()
        && export.data == *app.data
        && export.started > requested
    {
        return Ok(export.count);
    }

    // Move the guard into the blocking task. A closed HTTP connection must
    // not let another pass start writing before this task actually stops.
    let app = app.clone();
    spawn_blocking(move || {
        let started = Instant::now();
        let shuffle = app.config()["branding"]["shuffleHomepage"]
            .as_bool()
            .unwrap_or(true);
        let count = publish(&mut app.db()?, &app.data, shuffle)?;
        *previous = Some(Export {
            data: (*app.data).clone(),
            started,
            count,
        });
        Ok(count)
    })
    .await?
}

/// Call after committing a mutation. The SPA homepage is rendered dynamically.
pub async fn generate(app: &App) -> ApiResult<()> {
    refresh(app).await.map(|_| ())
}

async fn admin_export(
    State(app): State<App>,
    Extension(session): Extension<Session>,
) -> ApiResult<Json<Value>> {
    session.admin()?;
    let count = refresh(&app).await.map_err(export_error)?;
    Ok(Json(json!({
        "success": true, "albumCount": count,
        "message": format!("Generated static JSON for {count} albums"),
    })))
}

async fn manager_export(
    State(app): State<App>,
    Extension(session): Extension<Session>,
) -> ApiResult<Json<Value>> {
    session.manager()?;
    let count = refresh(&app).await.map_err(export_error)?;
    Ok(Json(json!({
        "success": true, "message": format!("Regenerated static JSON for {count} albums"),
    })))
}

fn export_error(_: ApiError) -> ApiError {
    ApiError::json(
        StatusCode::INTERNAL_SERVER_ERROR,
        json!({
            "success": false, "error": "Failed to regenerate static JSON"
        }),
    )
}

fn read_status(data: &Path) -> ApiResult<Value> {
    let path = safe_path(data, &[EXPORT_DIR, "_metadata.json"])?;
    let bytes = match fs::read(path) {
        Ok(bytes) => bytes,
        Err(err) if err.kind() == ErrorKind::NotFound => {
            return Ok(
                json!({"exists": false, "message": "Static JSON files have not been generated yet"}),
            );
        }
        Err(err) => return Err(err.into()),
    };
    let metadata: Value = serde_json::from_slice(&bytes)?;
    Ok(json!({
        "exists": true, "generatedAt": metadata["generatedAt"],
        "albumCount": metadata["albumCount"], "albums": metadata["albums"],
    }))
}

async fn status(
    State(app): State<App>,
    Extension(session): Extension<Session>,
) -> ApiResult<Response> {
    session.manager()?;
    let metadata = spawn_blocking(move || read_status(&app.data)).await??;
    Ok((
        [(header::CACHE_CONTROL, "private, no-store")],
        Json(metadata),
    )
        .into_response())
}

fn origin(app: &App, request: &RequestInfo) -> String {
    if let Some(site) = crate::env_value("SITE_URL").and_then(|s| crate::normalize_origin(&s)) {
        return site;
    }
    let site = app.site_url();
    if site.is_empty() {
        request.origin.clone()
    } else {
        site
    }
}

fn sitemap_xml(site: &str, albums: &[(String, bool)]) -> String {
    let site = site
        .replace('&', "&amp;")
        .replace('<', "&lt;")
        .replace('>', "&gt;");
    let mut xml = String::from(
        "<?xml version=\"1.0\" encoding=\"UTF-8\"?>\n<urlset xmlns=\"http://www.sitemaps.org/schemas/sitemap/0.9\">",
    );
    let mut entry = |path: &str, freq: &str, priority: &str| {
        xml.push_str(&format!(
            "\n  <url><loc>{site}{path}</loc><changefreq>{freq}</changefreq><priority>{priority}</priority></url>"
        ));
    };
    entry("/", "weekly", "1.0");
    entry("/license", "monthly", "0.5");
    for (name, _) in albums {
        entry(&format!("/album/{}", encoded(name)), "weekly", "0.8");
    }
    xml.push_str("\n</urlset>");
    xml
}

async fn sitemap(
    State(app): State<App>,
    Extension(request): Extension<RequestInfo>,
) -> ApiResult<Response> {
    let site = origin(&app, &request);
    let xml = spawn_blocking(move || -> ApiResult<_> {
        let albums = public_albums(&app.db()?)?;
        Ok(sitemap_xml(&site, &albums))
    })
    .await??;
    Ok((
        [
            (header::CONTENT_TYPE, "application/xml; charset=utf-8"),
            (header::CACHE_CONTROL, "no-store"),
        ],
        xml,
    )
        .into_response())
}

async fn robots(State(app): State<App>, Extension(request): Extension<RequestInfo>) -> Response {
    let site = origin(&app, &request);
    let body = format!(
        "User-agent: *\nDisallow: /primes/\nDisallow: /admin\nDisallow: /shared/\nDisallow: /api/\n\nSitemap: {site}/sitemap.xml\n"
    );
    ([(header::CACHE_CONTROL, "no-store")], body).into_response()
}
