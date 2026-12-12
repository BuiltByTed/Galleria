//! Galleria HTTP server, media workers and maintenance commands.
mod core;
mod state;
pub use core::*;
pub use state::*;
pub mod access;
pub mod accounts;
pub mod ai;
pub mod albums;
pub mod auth;
pub mod email;
pub mod folders;
pub mod gallery;
pub mod jobs;
pub mod maintenance;
pub mod notify;
pub mod oauth;
pub mod passkeys;
pub mod photos;
pub mod schema;
pub mod security;
pub mod session;
pub mod settings;
pub mod setup;
pub mod sharing;
pub mod static_json;
pub mod telemetry;
pub mod trackers;
pub mod uploads;
pub mod video;
pub mod web;
pub use session::{Session, User};

use axum::{
    Extension, Json, Router,
    extract::State,
    http::StatusCode,
    middleware,
    routing::{get, post},
};
use chrono::Datelike;
use serde_json::{Value, json};

#[derive(Clone, Debug)]
pub struct RequestInfo {
    pub ip: String,
    pub origin: String,
    pub secure: bool,
}

pub fn router(app: App) -> Router {
    let routes = Router::new()
        .route("/api/health", get(health))
        .route(
            "/api/current-year",
            get(|| async { Json(json!({"year":chrono::Local::now().year()})) }),
        )
        .route("/api/system/restart", post(restart))
        .merge(access::routes())
        .merge(accounts::routes())
        .merge(ai::routes())
        .merge(albums::routes())
        .merge(auth::routes())
        .merge(folders::routes())
        .merge(gallery::routes())
        .merge(jobs::routes())
        .merge(notify::routes())
        .merge(oauth::routes())
        .merge(passkeys::routes())
        .merge(security::routes())
        .merge(settings::routes())
        .merge(setup::routes())
        .merge(sharing::routes())
        .merge(static_json::routes())
        .merge(telemetry::routes())
        .merge(uploads::routes())
        .merge(web::routes())
        .layer(middleware::from_fn_with_state(
            app.clone(),
            session::middleware,
        ))
        .layer(middleware::from_fn_with_state(
            app.clone(),
            security::middleware,
        ))
        .layer(axum::extract::DefaultBodyLimit::max(1024 * 1024))
        .with_state(app);
    // Express accepted a trailing slash. Normalize once before matching so the
    // same authorization and request limits apply to either form.
    Router::new()
        .fallback_service(routes)
        .layer(middleware::from_fn(normalize_path))
}

async fn normalize_path(
    mut req: axum::extract::Request,
    next: middleware::Next,
) -> ApiResult<axum::response::Response> {
    let uri = req.uri();
    let path = uri.path();
    if path.starts_with("//") || !path.starts_with('/') {
        return Err(ApiError::bad("Invalid path"));
    }
    if path != "/" && path.ends_with('/') {
        let mut parts = uri.clone().into_parts();
        let mut clean = path.trim_end_matches('/').to_owned();
        if let Some(query) = uri.query() {
            clean.push('?');
            clean.push_str(query);
        }
        parts.path_and_query = Some(clean.parse().map_err(|_| ApiError::bad("Invalid path"))?);
        *req.uri_mut() =
            axum::http::Uri::from_parts(parts).map_err(|_| ApiError::bad("Invalid path"))?;
    }
    Ok(next.run(req).await)
}
async fn health(State(app): State<App>) -> ApiResult<Json<Value>> {
    let db = app.db()?;
    db.query_row("SELECT count(*) FROM sqlite_schema", [], |r| {
        r.get::<_, i64>(0)
    })?;
    Ok(Json(
        json!({"status":"ok","message":"Server is running","version":env!("CARGO_PKG_VERSION"),"runtime":"rust","revision":option_env!("GALLERIA_REVISION").unwrap_or("local")}),
    ))
}

async fn restart(
    State(app): State<App>,
    Extension(session): Extension<Session>,
) -> ApiResult<Json<Value>> {
    session.admin()?;
    if std::env::var_os("pm_id").is_none()
        && std::env::var("GALLERIA_SUPERVISED").as_deref() != Ok("1")
    {
        return Err(ApiError::json(
            StatusCode::SERVICE_UNAVAILABLE,
            json!({"success":false,"error":"Backend restart is unavailable"}),
        ));
    }
    app.shutdown.cancel();
    Ok(Json(
        json!({"success":true,"message":"Server restart initiated"}),
    ))
}
