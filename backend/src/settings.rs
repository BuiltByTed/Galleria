//! Runtime discovery and administrator configuration. Read and write the raw
//! settings so deployment credentials never reach the browser or config.json.
#[cfg(test)]
mod tests;
mod validation;

use crate::{ApiError, ApiResult, App, Session};
use axum::{
    Extension, Json, Router,
    extract::State,
    http::{StatusCode, header},
    response::{IntoResponse, Response},
    routing::{get, post},
};
use rusqlite::Connection;
use serde_json::{Value, json};
use std::{collections::HashSet, time::Duration};
use validation::{SECRET_MASK, mask_secrets, valid_email};
pub use validation::{check_optimization, updated_configuration};

pub fn routes() -> Router<App> {
    Router::new()
        .route("/api/config/runtime", get(runtime))
        .route("/api/config", get(read).put(update))
        .route("/api/config/validate-openai-key", post(validate_openai_key))
        .route("/api/config/test-email", post(test_email))
}

async fn runtime(State(app): State<App>) -> impl IntoResponse {
    (
        [(header::CACHE_CONTROL, "no-store")],
        Json(json!({
            "apiUrl": app.api_url(),
            "configExists": app.configured()
        })),
    )
}

fn stored_config(app: &App) -> ApiResult<Value> {
    if !app.configured() {
        return Err(ApiError::internal("Failed to read configuration"));
    }
    Ok(app.raw_config())
}

async fn read(
    State(app): State<App>,
    Extension(session): Extension<Session>,
) -> ApiResult<Response> {
    session.admin()?;
    let mut config = stored_config(&app)?;
    mask_secrets(&mut config);
    Ok(([(header::CACHE_CONTROL, "private, no-store")], Json(config)).into_response())
}

// A valid OAuth configuration alone is insufficient. At least one active
// administrator must still have a usable sign-in method after this change.
fn check_admin_access(db: &Connection, auth: &Value) -> ApiResult<()> {
    let mut authorized = HashSet::new();
    if auth["google"]["enabled"] == true {
        for email in auth["authorizedEmails"]
            .as_array()
            .into_iter()
            .flatten()
            .filter_map(Value::as_str)
        {
            authorized.insert(email.trim().to_lowercase());
        }
    }
    let mut stmt = db.prepare(
        "SELECT email, COALESCE(password_hash, '') <> '' OR
         CASE WHEN json_valid(passkeys) THEN json_array_length(passkeys) > 0 ELSE 0 END
         FROM users WHERE is_active=1 AND status='active' AND role='admin'",
    )?;
    let mut rows = stmt.query([])?;
    while let Some(row) = rows.next()? {
        if row.get::<_, bool>(1)? || authorized.contains(&row.get::<_, String>(0)?.to_lowercase()) {
            return Ok(());
        }
    }
    Err(ApiError::bad(
        "Keep a sign-in method available for at least one administrator",
    ))
}

fn notifications(before: &Value, after: &Value, actor: &str) -> Vec<(&'static str, Value)> {
    let mut events = Vec::new();
    if before["email"] != after["email"] {
        events.push(("smtpSettingsChanged", json!({"updatedBy": actor})));
    }
    if before["branding"] != after["branding"] {
        events.push(("brandingUpdated", json!({"updatedBy": actor})));
    }
    if events.is_empty() {
        // A push can appear on the lock screen. Include section names only.
        let sections = [
            ("environment", "Environment"),
            ("pushNotifications", "Push notifications"),
            ("openai", "OpenAI"),
            ("ai", "AI titles"),
            ("analytics", "Analytics"),
            ("externalLinks", "Links"),
            ("notificationPreferences", "Notification preferences"),
        ]
        .into_iter()
        .filter_map(|(key, label)| (before[key] != after[key]).then_some(label))
        .collect::<Vec<_>>();
        let description = if sections.is_empty() {
            "system configuration".to_owned()
        } else {
            sections.join(", ")
        };
        events.push((
            "configUpdated",
            json!({"updatedBy": actor, "settings": description}),
        ));
    }
    events
}

async fn update(
    State(app): State<App>,
    Extension(session): Extension<Session>,
    Json(patch): Json<Value>,
) -> ApiResult<Json<Value>> {
    let user = session.admin()?;
    let actor = user
        .name
        .as_deref()
        .filter(|name| !name.is_empty())
        .unwrap_or(&user.email);
    let events = {
        // Hold the lock across the entire read-modify-write operation. No
        // provider requests are made while other settings writes are blocked.
        let _lock = app.config_lock.lock().await;
        let current = stored_config(&app)?;
        let next = updated_configuration(&current, &patch)?;
        if patch["environment"].get("auth").is_some() {
            check_admin_access(&app.db()?, &next["environment"]["auth"])?;
        }
        app.save_config(&next)?;
        notifications(&current, &next, actor)
    };
    for (event, details) in events {
        if crate::notify::send(&app, event, details).await.is_err() {
            tracing::warn!(event, "Could not deliver configuration notification");
        }
    }
    Ok(Json(
        json!({"success":true,"message":"Configuration updated successfully"}),
    ))
}

async fn validate_openai_key(
    State(app): State<App>,
    Extension(session): Extension<Session>,
    Json(input): Json<Value>,
) -> ApiResult<Json<Value>> {
    session.admin()?;
    let Some(value) = input["apiKey"].as_str() else {
        return Err(ApiError::json(
            StatusCode::BAD_REQUEST,
            json!({"valid":false}),
        ));
    };
    if value.trim().is_empty() {
        return Ok(Json(json!({"valid":true})));
    }
    let key = if value == SECRET_MASK {
        app.raw_config()["openai"]["apiKey"]
            .as_str()
            .unwrap_or_default()
            .to_owned()
    } else {
        value.trim().to_owned()
    };
    // App's client refuses redirects. Do not read or log the response body,
    // as even a provider error may echo a portion of the API key.
    let valid = !key.is_empty()
        && key != SECRET_MASK
        && app
            .client
            .get("https://api.openai.com/v1/models")
            .bearer_auth(key)
            .timeout(Duration::from_secs(10))
            .send()
            .await
            .is_ok_and(|response| response.status().is_success());
    Ok(Json(json!({"valid":valid})))
}

async fn test_email(
    State(app): State<App>,
    Extension(session): Extension<Session>,
    Json(input): Json<Value>,
) -> ApiResult<Json<Value>> {
    session.admin()?;
    let email = input["email"]
        .as_str()
        .filter(|email| valid_email(email, true))
        .ok_or_else(|| ApiError::bad("Valid email address is required"))?;
    if !crate::email::send_test(&app, email).await {
        return Err(ApiError::internal(
            "Failed to send test email. Please check your SMTP configuration.",
        ));
    }
    Ok(Json(
        json!({"success":true,"message":format!("Test email sent successfully to {email}")}),
    ))
}
