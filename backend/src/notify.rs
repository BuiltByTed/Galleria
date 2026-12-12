//! Web Push for managers' jobs and site-wide admin events.

mod delivery;
mod preferences;
#[cfg(test)]
mod tests;

use crate::{ApiError, ApiResult, App, Session};
use axum::{
    Extension, Json, Router,
    body::Bytes,
    extract::State,
    http::{HeaderMap, StatusCode, header},
    response::IntoResponse,
    routing::{get, post},
};
use base64::{Engine, engine::general_purpose::URL_SAFE_NO_PAD as B64};
use rusqlite::{Connection, TransactionBehavior, params};
use serde_json::{Value, json};
use url::Url;
use web_push_native::jwt_simple::algorithms::{ECDSAP256PublicKeyLike, ES256KeyPair};

use delivery::{Device, deliver, subscriptions};

pub fn routes() -> Router<App> {
    let push = Router::new()
        .route("/config", get(config))
        .route("/subscriptions", get(list))
        .route("/subscribe", post(subscribe))
        .route("/unsubscribe", post(unsubscribe))
        .route("/generate-keys", post(generate))
        .route("/test", post(test_push));
    Router::new()
        .nest("/api/push-notifications", push.clone())
        .nest("/notifications", push)
        .route(
            "/api/notification-preferences",
            get(preferences::get).put(preferences::update),
        )
        .route(
            "/api/notification-preferences/reset",
            post(preferences::reset),
        )
}

fn public_key(key: &ES256KeyPair) -> String {
    B64.encode(key.public_key().public_key().to_bytes_uncompressed())
}

fn key_pair(private: &str, public: &str) -> Option<ES256KeyPair> {
    if private.len() != 43 || public.len() != 87 {
        return None;
    }
    let key = ES256KeyPair::from_bytes(&B64.decode(private).ok()?).ok()?;
    (public_key(&key) == public).then_some(key)
}

/// The configuration API validates changed fields even before push is enabled.
pub fn valid_vapid_pair(private: &str, public: &str) -> bool {
    key_pair(private, public).is_some()
}

pub fn valid_subject(subject: &str) -> bool {
    if subject.chars().any(|c| c.is_whitespace() || c.is_control()) {
        return false;
    }
    if let Some(mailbox) = subject.strip_prefix("mailto:") {
        return mailbox.split_once('@').is_some_and(|(name, domain)| {
            !name.is_empty()
                && !domain.is_empty()
                && !domain.contains('@')
                && !mailbox.contains([',', ';', '?', '<', '>', '#'])
        });
    }
    subject.starts_with("https://")
        && Url::parse(subject).is_ok_and(|url| {
            url.host().is_some() && url.username().is_empty() && url.password().is_none()
        })
}

const DEFAULT_SUBJECT: &str = "mailto:admin@example.com";

struct Vapid<'a> {
    key: ES256KeyPair,
    subject: &'a str,
}

impl<'a> Vapid<'a> {
    fn load(config: &'a Value) -> Option<Self> {
        let push = &config["pushNotifications"];
        if push["enabled"] != true {
            return None;
        }
        let subject = push["vapidSubject"]
            .as_str()
            .filter(|s| !s.is_empty())
            .unwrap_or(DEFAULT_SUBJECT);
        if !valid_subject(subject) {
            return None;
        }
        let key = key_pair(
            push["vapidPrivateKey"].as_str()?,
            push["vapidPublicKey"].as_str()?,
        )?;
        Some(Self { key, subject })
    }
}

pub fn valid_vapid(config: &Value) -> bool {
    config["pushNotifications"]["enabled"] != true || Vapid::load(config).is_some()
}

fn unavailable() -> ApiError {
    ApiError::new(
        StatusCode::SERVICE_UNAVAILABLE,
        "Push notifications are not enabled on this server",
    )
}

fn no_store(value: Value) -> impl IntoResponse {
    ([(header::CACHE_CONTROL, "private, no-store")], Json(value))
}

async fn config(
    State(app): State<App>,
    Extension(session): Extension<Session>,
) -> ApiResult<impl IntoResponse> {
    session.manager()?;
    let config = app.config();
    let public = Vapid::load(&config).map(|v| public_key(&v.key));
    Ok(no_store(
        json!({ "enabled": public.is_some(), "vapidPublicKey": public }),
    ))
}

async fn list(
    State(app): State<App>,
    Extension(session): Extension<Session>,
) -> ApiResult<impl IntoResponse> {
    let id = session.manager()?.id;
    let endpoints: Vec<_> = subscriptions(&app.db()?, Some(id), false)?
        .into_iter()
        .map(|sub| sub.endpoint)
        .collect();
    Ok(no_store(
        json!({"success": true, "subscriptions": endpoints}),
    ))
}

async fn subscribe(
    State(app): State<App>,
    Extension(session): Extension<Session>,
    headers: HeaderMap,
    Json(input): Json<Value>,
) -> ApiResult<Json<Value>> {
    let id = session.manager()?.id;
    let _lock = app.config_lock.lock().await;
    Vapid::load(&app.config()).ok_or_else(unavailable)?;
    let sub = &input["subscription"];
    let device = Device::new(
        sub["endpoint"].as_str().unwrap_or_default(),
        sub["keys"]["p256dh"].as_str().unwrap_or_default(),
        sub["keys"]["auth"].as_str().unwrap_or_default(),
    )
    .ok_or_else(|| ApiError::bad("Invalid subscription object"))?;
    let agent = headers
        .get(header::USER_AGENT)
        .and_then(|v| v.to_str().ok())
        .unwrap_or("Unknown");
    save_subscription(&app.db()?, id, &device, agent)?;
    Ok(Json(
        json!({"success": true, "message": "Subscription saved successfully"}),
    ))
}

fn save_subscription(db: &Connection, user: i64, sub: &Device, agent: &str) -> ApiResult<()> {
    let changed = db.execute(
        "INSERT INTO push_subscriptions (user_id, endpoint, p256dh, auth, user_agent)
         VALUES (?, ?, ?, ?, ?)
         ON CONFLICT(endpoint) DO UPDATE SET
            last_used_at = datetime('now'), user_agent = excluded.user_agent,
            p256dh = excluded.p256dh, auth = excluded.auth
         WHERE push_subscriptions.user_id = excluded.user_id",
        params![user, sub.endpoint, sub.p256dh, sub.auth, agent],
    )?;
    if changed == 0 {
        return Err(ApiError::conflict(
            "Subscription already in use. Unsubscribe this device and try again.",
        ));
    }
    Ok(())
}

fn remove_subscription(db: &Connection, user: i64, endpoint: &str) -> ApiResult<()> {
    let changed = db.execute(
        "DELETE FROM push_subscriptions WHERE user_id = ? AND endpoint = ?",
        params![user, endpoint],
    )?;
    if changed == 0 {
        return Err(ApiError::not_found("Subscription not found"));
    }
    Ok(())
}

async fn unsubscribe(
    State(app): State<App>,
    Extension(session): Extension<Session>,
    Json(input): Json<Value>,
) -> ApiResult<Json<Value>> {
    let user = session.manager()?;
    let endpoint = input["endpoint"]
        .as_str()
        .filter(|s| !s.is_empty() && s.len() <= 4096)
        .ok_or_else(|| ApiError::bad("Endpoint is required"))?;
    remove_subscription(&app.db()?, user.id, endpoint)?;
    Ok(Json(
        json!({"success": true, "message": "Subscription removed successfully"}),
    ))
}

async fn generate(
    State(app): State<App>,
    Extension(session): Extension<Session>,
    body: Bytes,
) -> ApiResult<Json<Value>> {
    let admin = session.admin()?;
    // Older clients sent an empty request. Current clients also protect against stale tabs.
    let input: Value = if body.is_empty() {
        json!({})
    } else {
        serde_json::from_slice(&body).map_err(|_| ApiError::bad("Invalid request body"))?
    };
    if !input.is_object() {
        return Err(ApiError::bad("Invalid request body"));
    }
    rotate(&app, &admin.email, input.get("expectedPublicKey")).await
}

async fn rotate(app: &App, login: &str, expected: Option<&Value>) -> ApiResult<Json<Value>> {
    let _lock = app.config_lock.lock().await;
    let mut config = app.raw_config();
    let push = &mut config["pushNotifications"];
    let current = push["vapidPublicKey"].as_str().unwrap_or("");
    if expected.is_some_and(|value| value.as_str() != Some(current)) {
        return Err(ApiError::conflict(
            "The push keys have changed. Reload settings before generating new keys.",
        ));
    }

    let subject = push["vapidSubject"]
        .as_str()
        .filter(|s| *s != DEFAULT_SUBJECT && valid_subject(s))
        .map(str::to_owned)
        .unwrap_or_else(|| {
            let mailto = format!("mailto:{login}");
            if valid_subject(&mailto) {
                return mailto;
            }
            let site = app.site_url();
            if valid_subject(&site) {
                site
            } else {
                DEFAULT_SUBJECT.to_owned()
            }
        });
    let key = ES256KeyPair::generate();
    let public = public_key(&key);
    if !push.is_object() {
        *push = json!({});
    }
    push["enabled"] = true.into();
    push["vapidPublicKey"] = public.clone().into();
    push["vapidPrivateKey"] = B64.encode(key.to_bytes()).into();
    push["vapidSubject"] = subject.clone().into();

    // A failed config write must not erase existing devices.
    let mut db = app.db()?;
    let transaction = db.transaction_with_behavior(TransactionBehavior::Immediate)?;
    let cleared = transaction.execute("DELETE FROM push_subscriptions", [])?;
    app.save_config(&config)?;
    transaction.commit()?;

    Ok(Json(json!({
        "success": true, "publicKey": public, "privateKey": "********",
        "vapidSubject": subject, "clearedSubscriptions": cleared
    })))
}

async fn test_push(
    State(app): State<App>,
    Extension(session): Extension<Session>,
) -> ApiResult<Json<Value>> {
    let user = session.manager()?;
    let name = user
        .name
        .as_deref()
        .filter(|s| !s.is_empty())
        .unwrap_or(&user.email);
    if deliver(
        &app,
        Some(user.id),
        "testNotification",
        json!({"userName": name}),
    )
    .await?
        == 0
    {
        return Err(ApiError::conflict(
            "No device accepted the notification. Check your subscription and try again.",
        ));
    }
    Ok(Json(
        json!({"success": true, "message": "Test notification sent"}),
    ))
}

/// Deliver a preference-controlled event to active administrators.
pub async fn send(app: &App, event: &str, details: Value) -> ApiResult<()> {
    deliver(app, None, event, details).await.map(|_| ())
}

/// Notify the manager or admin who started a job.
pub async fn user(app: &App, id: i64, event: &str, details: Value) -> ApiResult<()> {
    deliver(app, Some(id), event, details).await.map(|_| ())
}

pub fn cleanup(app: &App) -> ApiResult<()> {
    app.db()?.execute(
        "DELETE FROM push_subscriptions WHERE datetime(last_used_at) < datetime('now','-90 days')",
        [],
    )?;
    Ok(())
}
