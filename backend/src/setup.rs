//! First-run setup, public navigation, and manager-editable branding.
mod avatar;
mod branding;
mod links;

pub use avatar::generate_favicons;
pub use branding::{public_branding, validate_branding};
pub use links::{public_links, validate_links};

use crate::{ApiError, ApiResult, App, RequestInfo, auth, random_hex, safe_path};
use axum::{
    Extension, Json, Router,
    extract::{DefaultBodyLimit, State},
    http::{HeaderMap, header},
    routing::{get, post},
};
use regex::Regex;
use rusqlite::{Connection, TransactionBehavior, params};
use serde_json::{Value, json};
use std::{fs, sync::LazyLock};
use url::{Position, Url};

#[cfg(test)]
mod tests;

pub fn routes() -> Router<App> {
    // Allow multipart framing in addition to the 5 MiB file limit.
    let upload_limit = DefaultBodyLimit::max(6 * 1024 * 1024);
    Router::new()
        .route("/api/setup/status", get(status))
        .route("/api/setup/initialize", post(initialize))
        .route(
            "/api/setup/upload-avatar",
            post(avatar::setup_upload).layer(upload_limit),
        )
        .route("/api/branding", get(branding::read).put(branding::update))
        .route(
            "/api/branding/upload-avatar",
            post(avatar::manager_upload).layer(upload_limit),
        )
        .route("/api/external-links", get(links::read).put(links::update))
        .route("/api/external-pages", get(links::pages))
}

// An account, even an inactive one, is evidence that an installation has
// already been claimed. Display names and missing files must never reset it.
fn setup_locked(app: &App, db: &Connection) -> ApiResult<bool> {
    Ok(app.configured() || safe_path(&app.data, &["config.json"])?.try_exists()? || has_users(db)?)
}

fn has_users(db: &Connection) -> ApiResult<bool> {
    Ok(db.prepare("SELECT 1 FROM users LIMIT 1")?.exists([])?)
}

fn require_new_install(app: &App, db: &Connection) -> ApiResult<()> {
    if setup_locked(app, db)? {
        return Err(ApiError::conflict(
            "Setup is already complete or in progress",
        ));
    }
    Ok(())
}

async fn status(State(app): State<App>) -> ApiResult<impl axum::response::IntoResponse> {
    let complete = app.configured() || setup_locked(&app, &app.db()?)?;
    if !complete {
        crate::telemetry::installation(&app, false);
    }
    let photos = safe_path(&app.data, &["photos"])?;
    let has_photos = photos.is_dir()
        && fs::read_dir(&photos)?.any(|entry| {
            entry
                .and_then(|item| item.file_type())
                .is_ok_and(|kind| kind.is_dir())
        });
    Ok((
        [(header::CACHE_CONTROL, "no-store")],
        Json(json!({
            "setupComplete": complete,
            "checks": {
                "configExists": app.data.join("config.json").is_file(),
                "databaseExists": app.data.join("gallery.db").is_file(),
                "photosDirExists": photos.is_dir(),
                "optimizedDirExists": app.data.join("optimized").is_dir(),
                "hasPhotos": has_photos,
                "isConfigured": app.configured(),
            }
        })),
    ))
}

struct FirstAdmin {
    login: String,
    password_hash: Option<String>,
    name: Option<String>,
}

fn text<'a>(input: &'a Value, key: &str) -> &'a str {
    input[key].as_str().unwrap_or_default().trim()
}

async fn prepare_admin(input: &Value, config: &mut Value) -> ApiResult<FirstAdmin> {
    static USERNAME: LazyLock<Regex> =
        LazyLock::new(|| Regex::new(r"^[A-Za-z0-9][A-Za-z0-9_.-]{2,63}$").unwrap());
    static EMAIL: LazyLock<Regex> =
        LazyLock::new(|| Regex::new(r"^[^\s@,;<>]+@[^\s@,;<>]+\.[^\s@,;<>]+$").unwrap());
    let google = match input["authMethod"].as_str() {
        Some("password") => false,
        Some("google") => true,
        _ => {
            return Err(ApiError::bad(
                "A supported authentication method is required",
            ));
        }
    };
    // Legacy clients supplied authorizedEmail for password accounts.
    let username = !google && input.get("adminUsername").is_some();
    let login = text(
        input,
        if username {
            "adminUsername"
        } else {
            "authorizedEmail"
        },
    );
    if username {
        if !USERNAME.is_match(login) {
            return Err(ApiError::bad(
                "Username must be 3–64 letters, numbers, dots, underscores or hyphens, starting with a letter or number",
            ));
        }
    } else if login.len() > 254 || !EMAIL.is_match(login) {
        return Err(ApiError::bad("A valid email address is required"));
    }

    let auth = &mut config["environment"]["auth"];
    auth["sessionSecret"] = json!(random_hex(32));
    let (name, password_hash) = if google {
        let client_id = text(input, "googleClientId");
        let client_secret = text(input, "googleClientSecret");
        if client_id.is_empty() || client_secret.is_empty() {
            return Err(ApiError::bad("Google client ID and secret are required"));
        }
        auth["google"] =
            json!({"enabled": true, "clientId": client_id, "clientSecret": client_secret});
        auth["authorizedEmails"] = json!([login]);
        (None, None)
    } else {
        let name = text(input, "adminName");
        if name.is_empty() || name.chars().count() > 200 {
            return Err(ApiError::bad(
                "An administrator name of up to 200 characters is required",
            ));
        }
        // Do not trim password whitespace.
        let password = input["adminPassword"].as_str().unwrap_or_default();
        let hash = auth::hash_password(password).await?;
        auth["google"] = json!({"enabled": false, "clientId": "", "clientSecret": ""});
        auth["authorizedEmails"] = json!([]);
        (Some(name.to_owned()), Some(hash))
    };
    Ok(FirstAdmin {
        login: login.to_owned(),
        password_hash,
        name,
    })
}

fn setup_config(app: &App, origin: &str, input: &Value) -> ApiResult<Value> {
    let site = text(input, "siteName");
    if site.is_empty() || site.chars().count() > 200 {
        return Err(ApiError::bad(
            "A site name of up to 200 characters is required",
        ));
    }
    let mut config = app.raw_config();
    let mut branding = json!({
        "siteName": site,
        "metaKeywords": format!("photography, portfolio, {}", site.to_lowercase()),
        "metaDescription": format!("Photography portfolio by {site}"),
        "language": "en",
    });
    for key in [
        "primaryColor",
        "secondaryColor",
        "language",
        "metaDescription",
    ] {
        if let Some(value) = input.get(key) {
            if key == "metaDescription" && value.as_str().is_some_and(|s| s.trim().is_empty()) {
                continue;
            }
            branding[key] = value.clone();
        }
    }
    validate_branding(&mut branding)?;
    branding::merge(&mut config, &branding)?;
    // A standalone API_URL or BACKEND_DOMAIN identifies the API only. The
    // website's URL comes from its own overrides or the trusted browser origin.
    let origin = ["FRONTEND_DOMAIN", "DOMAIN"]
        .iter()
        .filter_map(|name| std::env::var(name).ok())
        .find_map(|value| crate::normalize_origin(&value))
        .or_else(|| crate::normalize_origin(origin))
        .ok_or_else(|| ApiError::bad("Invalid public site URL"))?;
    let url = Url::parse(&origin).map_err(|_| ApiError::bad("Invalid public site URL"))?;
    let env = &mut config["environment"];
    env["frontend"]["apiUrl"] = json!(app.api_url());
    env["frontend"]["siteUrl"] = json!(origin);
    env["backend"]["allowedOrigins"] = json!([origin]);
    env["security"]["allowedHosts"] = json!([&url[Position::BeforeHost..Position::AfterPort]]);
    Ok(config)
}

// A failed COMMIT may leave the outcome uncertain. Only undo our own file
// when a fresh transaction confirms there are no accounts. In every other
// case keep setup locked by leaving the config in place.
fn undo_failed_claim(app: &App, installed: &fs::File, config: &Value) -> ApiResult<()> {
    use std::io::{Read, Seek};

    let mut db = app.db()?;
    let tx = db.transaction_with_behavior(TransactionBehavior::Immediate)?;
    if app.configured() || has_users(&tx)? {
        return Err(ApiError::conflict("An existing installation was detected"));
    }
    let path = safe_path(&app.data, &["config.json"])?;
    let mut expected = serde_json::to_vec_pretty(config)?;
    expected.push(b'\n');
    let original = installed.metadata()?;
    // Read through the descriptor from persist_noclobber. Check that the
    // destination still names this file immediately before removal.
    let mut file = installed.try_clone()?;
    file.rewind()?;
    let mut actual = Vec::new();
    file.take(expected.len() as u64 + 1)
        .read_to_end(&mut actual)?;
    let current = fs::symlink_metadata(&path)?;
    #[cfg(unix)]
    let same_file = {
        use std::os::unix::fs::MetadataExt;
        current.dev() == original.dev() && current.ino() == original.ino()
    };
    #[cfg(not(unix))]
    let same_file = current.created()? == original.created()?;
    if !same_file
        || !current.is_file()
        || current.modified()? != original.modified()?
        || current.len() != expected.len() as u64
        || actual != expected
    {
        return Err(ApiError::conflict("Configuration changed during setup"));
    }
    fs::remove_file(path)?;
    Ok(())
}

// Serialize first-admin creation across processes using SQLite. Never replace
// a config that appeared after the initial check or activate an uncommitted user.
fn claim(app: &App, admin: &FirstAdmin, config: &Value) -> ApiResult<()> {
    let mut db = app.db()?;
    let tx = db.transaction_with_behavior(TransactionBehavior::Immediate)?;
    require_new_install(app, &tx)?;
    let google = admin.password_hash.is_none();
    let methods = if google {
        r#"["google"]"#
    } else {
        r#"["credentials"]"#
    };
    tx.execute(
        "INSERT INTO users(email, password_hash, auth_methods, name, email_verified, role, status)
         VALUES (?1, ?2, ?3, ?4, ?5, 'admin', 'active')",
        params![
            admin.login,
            admin.password_hash,
            methods,
            admin.name,
            google
        ],
    )?;
    let path = safe_path(&app.data, &["config.json"])?;
    let (staged, publish) = app.stage_config(config)?;
    let installed = staged.persist_noclobber(path).map_err(|e| e.error)?;
    if let Err(error) = tx.commit() {
        drop(db);
        if undo_failed_claim(app, &installed, config).is_err() {
            tracing::error!(
                "Setup commit failed. Check the existing configuration and accounts before restarting."
            );
        }
        return Err(error.into());
    }
    publish();
    Ok(())
}

async fn initialize(
    State(app): State<App>,
    Extension(request): Extension<RequestInfo>,
    headers: HeaderMap,
    Json(input): Json<Value>,
) -> ApiResult<Json<Value>> {
    require_new_install(&app, &app.db()?)?;
    // The shared security middleware has already checked the Origin allowlist.
    let origin = headers
        .get(header::ORIGIN)
        .and_then(|h| h.to_str().ok())
        .unwrap_or(&request.origin);
    let mut config = setup_config(&app, origin, &input)?;
    let admin = prepare_admin(&input, &mut config).await?;
    {
        let _media = app.media_lock.lock().await;
        let _config = app.config_lock.lock().await;
        require_new_install(&app, &app.db()?)?;
        for folder in ["photos", "optimized"] {
            fs::create_dir_all(safe_path(&app.data, &[folder])?)?;
        }
        avatar::ensure_avatar(&app).await?;
        branding::merge(&mut config, &avatar::paths())?;
        claim(&app, &admin, &config)?;
    }
    crate::telemetry::installation(&app, true);
    Ok(Json(json!({
        "success": true, "message": "Configuration initialized successfully", "requiresRestart": false
    })))
}
