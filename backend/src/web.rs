//! Browser entry points. Only the built client assets and selected icons are
//! public files. Album data is always read through the live publication rules.
use axum::{
    Extension, Json, Router,
    extract::{Request, State},
    http::{HeaderValue, StatusCode, header},
    response::{Html, IntoResponse, Response},
    routing::get,
};
use base64::{Engine, engine::general_purpose::STANDARD};
use percent_encoding::percent_decode_str;
use serde_json::{Value, json};
use std::path::{Path, PathBuf};
use tower::ServiceExt;
use tower_http::services::ServeFile;

use crate::{ApiError, ApiResult, App, RequestInfo, gallery, random_hex, safe_path, setup};

mod html;
mod metadata;
#[cfg(test)]
mod tests;

const PRIVATE: &str = "private, no-cache, no-store, must-revalidate";
const ICONS: [&str; 5] = [
    "apple-touch-icon.png",
    "icon-192.png",
    "icon-512.png",
    "favicon.ico",
    "favicon.png",
];

pub fn routes() -> Router<App> {
    Router::new()
        .route("/health", get(health))
        .route("/manifest.json", get(manifest))
        .route("/albums-data/homepage.json", get(homepage))
        .fallback(get(frontend))
}

async fn health() -> Json<Value> {
    Json(json!({"status": "ok", "message": "Frontend server is running"}))
}

async fn manifest(State(app): State<App>) -> impl IntoResponse {
    let branding = setup::public_branding(&app.config()["branding"]);
    let name = branding["siteName"].as_str().unwrap_or("Galleria");
    let body = json!({
        "name": name, "short_name": name, "description": format!("Photography portfolio by {name}"),
        "start_url": "/", "display": "standalone", "background_color": "#000000", "theme_color": "#000000",
        "icons": [
            {"src": "/icon-192.png", "sizes": "192x192", "type": "image/png", "purpose": "any"},
            {"src": "/icon-512.png", "sizes": "512x512", "type": "image/png", "purpose": "any"},
            {"src": "/icon-512.png", "sizes": "512x512", "type": "image/png", "purpose": "maskable"}
        ]
    });
    ([(header::CACHE_CONTROL, "no-cache")], Json(body))
}

fn shuffle(config: &Value) -> bool {
    config["branding"]["shuffleHomepage"]
        .as_bool()
        .unwrap_or(true)
}

async fn homepage(State(app): State<App>) -> ApiResult<impl IntoResponse> {
    let data = tokio::task::spawn_blocking(move || {
        gallery::homepage_json(&app.db()?, shuffle(&app.config()))
    })
    .await??;
    Ok(([(header::CACHE_CONTROL, PRIVATE)], Json(data)))
}

fn not_found() -> ApiError {
    ApiError::not_found("Not found")
}

fn parts(path: &str) -> ApiResult<Vec<String>> {
    let path = path
        .strip_prefix('/')
        .ok_or_else(not_found)?
        .trim_end_matches('/');
    if path.is_empty() {
        return Ok(Vec::new());
    }
    path.split('/')
        .map(|part| {
            let decoded = percent_decode_str(part)
                .decode_utf8()
                .map_err(|_| not_found())?;
            if !crate::valid_name(&decoded) || decoded.starts_with('.') {
                return Err(not_found());
            }
            Ok(decoded.into_owned())
        })
        .collect()
}

// Resolve against trusted roots only. Do not follow an uploaded symlink or
// attempt to open a directory, device or FIFO as a file.
fn file(root: &Path, fields: &[&str]) -> Option<PathBuf> {
    let path = safe_path(root, fields).ok()?;
    path.is_file().then_some(path)
}

fn icon(app: &App, name: &str) -> Option<PathBuf> {
    file(&app.data, &["icons", name])
        .or_else(|| file(&app.root, &["frontend", "dist", name]))
        .or_else(|| {
            let default_icon = if name.starts_with("favicon") {
                "icon-192.png"
            } else {
                name
            };
            file(&app.root, &["config", "icons", default_icon])
        })
}

fn avatar(app: &App) -> Option<String> {
    let path = file(&app.data, &["photos", "avatar-header.webp"])?;
    // Oversized legacy avatars can load via their normal URL.
    if path.metadata().ok()?.len() > 1024 * 1024 {
        return None;
    }
    Some(format!(
        "data:image/webp;base64,{}",
        STANDARD.encode(std::fs::read(path).ok()?)
    ))
}

async fn asset(req: Request, path: PathBuf, policy: Option<HeaderValue>) -> ApiResult<Response> {
    let response = ServeFile::new(path)
        .oneshot(req)
        .await
        .unwrap_or_else(|never| match never {});
    let mut response = response.into_response();
    if response.status() == StatusCode::NOT_FOUND {
        return Err(not_found());
    }
    let headers = response.headers_mut();
    headers.insert(header::CACHE_CONTROL, HeaderValue::from_static("no-cache"));
    if let Some(csp) = policy {
        headers.insert(header::CONTENT_SECURITY_POLICY, csp);
    }
    Ok(response)
}

async fn frontend(
    State(app): State<App>,
    Extension(info): Extension<RequestInfo>,
    req: Request,
) -> ApiResult<Response> {
    let path = parts(req.uri().path())?;
    let first = path.first().map_or("", String::as_str);
    if path.len() == 1 && ICONS.contains(&first) {
        return asset(req, icon(&app, first).ok_or_else(not_found)?, None).await;
    }
    // These namespaces belong to the API or to private generated artifacts.
    // An unmatched route must never receive an HTML shell with a 200 status.
    match first.to_ascii_lowercase().as_str() {
        "api"
        | "photos"
        | "optimized"
        | "videos"
        | "logs"
        | "notifications"
        | "albums-data"
        | "homepage-prerendered.html"
        | "stats.html"
        | "sitemap.xml"
        | "robots.txt"
        | "manifest.json"
        | "health" => return Err(not_found()),
        "assets" | "fonts" | "primes" | "sw.js" => {
            if first == "sw.js" && path.len() != 1 {
                return Err(not_found());
            }
            let mut fields = vec!["frontend", "dist"];
            fields.extend(path.iter().map(String::as_str));
            if first == "primes" && path.len() == 1 {
                fields.push("index.html");
            }
            let target = file(&app.root, &fields).ok_or_else(not_found)?;
            let policy = match first {
                "sw.js" => Some(html::worker_csp(&app.api_url(), &info.origin)?),
                "primes" => Some(HeaderValue::from_static(
                    "default-src 'self'; style-src 'self' 'unsafe-inline'; object-src 'none'; frame-ancestors 'none'",
                )),
                _ => None,
            };
            return asset(req, target, policy).await;
        }
        _ => {}
    }
    let photo = req.uri().query().and_then(|q| {
        url::form_urlencoded::parse(q.as_bytes())
            .find(|(key, _)| key == "photo")
            .map(|(_, filename)| filename.into_owned())
    });
    tokio::task::spawn_blocking(move || document(&app, &info.origin, &path, photo.as_deref()))
        .await?
}

fn document(app: &App, origin: &str, path: &[String], photo: Option<&str>) -> ApiResult<Response> {
    let index = file(&app.root, &["frontend", "dist", "index.html"]).ok_or_else(|| {
        ApiError::new(
            StatusCode::SERVICE_UNAVAILABLE,
            "Frontend build unavailable",
        )
    })?;
    let template = std::fs::read_to_string(index)?;
    let config = app.config();
    let stored = &config["branding"];
    let mut branding = setup::public_branding(stored);
    // The original browser bootstrap has a blue secondary accent when no
    // installation color was saved. Existing configured colors take priority.
    if stored["secondaryColor"].as_str().is_none_or(str::is_empty) {
        branding["secondaryColor"] = json!("#3b82f6");
    }
    let name = branding["siteName"]
        .as_str()
        .unwrap_or("Galleria")
        .to_owned();
    if stored["metaDescription"].as_str().is_none_or(str::is_empty) {
        branding["metaDescription"] = json!(format!("Photography portfolio by {name}."));
    }
    if stored["metaKeywords"].as_str().is_none_or(str::is_empty) {
        branding["metaKeywords"] = json!(format!(
            "{name}, photography, portfolio, photographer, landscape photography, portrait photography"
        ));
    }
    branding["headerAvatarBase64"] = json!(avatar(app));
    let api = app.api_url();
    let api = if api.is_empty() { origin } else { &api };
    let site = app.site_url();
    let site = if site.is_empty() { origin } else { &site };
    let nonce = random_hex(18);
    let page = html::Page::new(path);
    let mut initial_data = None;
    let mut preview = None;
    if app.configured() {
        if path.is_empty() {
            initial_data = initial(app, &config)
                .inspect_err(|_| tracing::warn!("Homepage data unavailable during rendering"))
                .ok();
        } else if matches!(page.route.as_str(), "album" | "video" | "shared") {
            // Neither the URL nor the error may expose a private share key.
            preview = metadata::load(app, path, photo, api, site)
                .inspect_err(|_| tracing::warn!("Public preview metadata unavailable"))
                .unwrap_or_default();
        }
    }
    let markup = page.render(
        &template,
        html::Context {
            api,
            site,
            nonce: &nonce,
            branding: &branding,
            preview: preview.as_ref(),
            analytics: config["analytics"]["openobserve"]["enabled"]
                .as_bool()
                .unwrap_or(false),
            initial_data: initial_data.as_ref(),
        },
    );
    let mut response = Html(markup).into_response();
    let headers = response.headers_mut();
    headers.insert(header::CACHE_CONTROL, HeaderValue::from_static(PRIVATE));
    headers.insert(
        header::CONTENT_SECURITY_POLICY,
        html::csp(api, origin, &nonce)?,
    );
    if page.sensitive {
        headers.insert(
            header::REFERRER_POLICY,
            HeaderValue::from_static("no-referrer"),
        );
        headers.insert(
            "x-robots-tag",
            HeaderValue::from_static("noindex, nofollow"),
        );
    }
    Ok(response)
}

// Use the same SQLite read snapshot for navigation and photos. Stale files in
// frontend/dist must not bring a hidden album back after its access changes.
fn initial(app: &App, config: &Value) -> ApiResult<Value> {
    let mut db = app.db()?;
    let tx = db.transaction()?;
    let albums = gallery::lists(&tx, false)?;
    let homepage = gallery::homepage_json(&tx, shuffle(config))?;
    tx.commit()?;
    Ok(json!({
        "albums": albums,
        "homepage": homepage,
        "externalLinks": { "externalLinks": setup::public_links(&config["externalLinks"]) },
    }))
}
