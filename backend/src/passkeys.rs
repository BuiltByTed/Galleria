//! Browser passkeys and step-up authentication for sensitive account operations.
//! A challenge is scoped to the browser session, purpose and account. The state
//! returned by webauthn-rs must never be included in the public options.
mod ceremony;
mod store;

#[cfg(test)]
mod tests;

use crate::{ApiError, ApiResult, App, Session, User};
use axum::{
    Extension, Json, Router,
    extract::{Path, State},
    http::StatusCode,
    routing::{delete, get, post},
};
use ceremony::{Assertion, RelyingParty};
use chrono::Utc;
use serde::{Serialize, de::DeserializeOwned};
use serde_json::{Value, json};
use uuid::Uuid;
use webauthn_rs::prelude::PasskeyRegistration;

const REGISTER: &str = "passkeyRegistration";
const AUTHENTICATE: &str = "passkeyAuthentication";
const REAUTH: &str = "passkeyReauth";
const EXPIRES_MS: i64 = 5 * 60 * 1000;
const INVALID: &str = "Passkey verification failed";

pub fn routes() -> Router<App> {
    Router::new().nest(
        "/api/auth-extended/passkey",
        Router::new()
            .route("/register-options", post(register_options))
            .route("/register-verify", post(register_verify))
            .route("/reauth-options", post(reauth_options))
            .route("/auth-options", post(auth_options))
            .route("/auth-verify", post(auth_verify))
            .route("/list", get(list))
            .route("/{id}", delete(remove)),
    )
}

fn remember(
    session: &Session,
    purpose: &str,
    user: Option<i64>,
    session_id: Option<&str>,
    state: impl Serialize,
) -> ApiResult<()> {
    let state = serde_json::to_value(state)?;
    session.put(
        purpose,
        json!({
            "expires": Utc::now().timestamp_millis() + EXPIRES_MS,
            "sessionId": session_id,
            "user": user,
            "state": state,
        }),
    );
    Ok(())
}

fn take<T: DeserializeOwned>(
    session: &Session,
    purpose: &str,
    user: Option<i64>,
    session_id: Option<&str>,
) -> Option<T> {
    // A delayed callback from another tab shouldn't burn a newer challenge.
    if session.get(purpose)?["sessionId"].as_str() != session_id {
        return None;
    }
    // Atomically consume before verification, including for synced passkeys
    // whose signature counter is always zero.
    let mut challenge = session.take(purpose)?;
    if challenge["sessionId"].as_str() != session_id
        || challenge["user"].as_i64() != user
        || challenge["expires"].as_i64()? <= Utc::now().timestamp_millis()
    {
        return None;
    }
    serde_json::from_value(challenge["state"].take()).ok()
}

fn expired() -> ApiError {
    ApiError::bad("Invalid or expired challenge")
}

async fn register_options(
    State(app): State<App>,
    Extension(session): Extension<Session>,
) -> ApiResult<Json<Value>> {
    let user = session.auth()?;
    let existing = store::list(&app.db()?, user.id)?;
    let (options, state) = RelyingParty::from_app(&app)?.registration(
        user.id,
        &user.email,
        display_name(user),
        &existing,
    )?;
    remember(&session, REGISTER, Some(user.id), None, state)?;
    Ok(Json(options))
}

async fn register_verify(
    State(app): State<App>,
    Extension(session): Extension<Session>,
    Json(mut body): Json<Value>,
) -> ApiResult<Json<Value>> {
    let user = session.auth()?;
    let name = match &body["name"] {
        Value::Null => "",
        Value::String(name) if name.encode_utf16().count() <= 200 => name.trim(),
        _ => return Err(ApiError::bad("Invalid passkey name")),
    };
    let name = if name.is_empty() {
        format!("Passkey {}", Utc::now().timestamp_millis())
    } else {
        name.to_owned()
    };
    if body["credential"].is_null() {
        return Err(ApiError::bad("Missing credential"));
    }
    let state: PasskeyRegistration =
        take(&session, REGISTER, Some(user.id), None).ok_or_else(expired)?;
    let rp = RelyingParty::from_app(&app)?;
    let credential = body["credential"].take();
    let key = tokio::task::spawn_blocking(move || rp.register(credential, state, name))
        .await?
        .ok_or_else(|| ApiError::bad(INVALID))?;
    store::add(&mut app.db()?, user.id, &key)?;
    notify(&app, user, "passkeyCreated", &key["name"]).await;
    Ok(Json(json!({
        "success": true, "passkey": { "id": key["id"], "name": key["name"] }
    })))
}

fn start_assertion(
    app: &App,
    session: &Session,
    purpose: &str,
    owner: Option<i64>,
) -> ApiResult<Json<Value>> {
    let (mut options, state) = RelyingParty::from_app(app)?.assertion()?;
    let session_id = Uuid::new_v4().to_string();
    remember(session, purpose, owner, Some(&session_id), state)?;
    options["sessionId"] = json!(session_id);
    Ok(Json(options))
}

// This public route deliberately does no user lookup. Any email supplied by
// older clients gets the same discoverable request with an empty allow list.
async fn auth_options(
    State(app): State<App>,
    Extension(session): Extension<Session>,
) -> ApiResult<Json<Value>> {
    start_assertion(&app, &session, AUTHENTICATE, None)
}

async fn reauth_options(
    State(app): State<App>,
    Extension(session): Extension<Session>,
) -> ApiResult<Json<Value>> {
    let id = session.auth()?.id;
    if store::list(&app.db()?, id)?.is_empty() {
        return Err(step_up_error("No passkeys registered", "no_passkeys"));
    }
    start_assertion(&app, &session, REAUTH, Some(id))
}

async fn auth_verify(
    State(app): State<App>,
    Extension(session): Extension<Session>,
    Json(body): Json<Value>,
) -> ApiResult<Json<Value>> {
    let credential = &body["credential"];
    let Some(session_id) = body["sessionId"].as_str() else {
        return Err(ApiError::bad("Missing required fields"));
    };
    if credential["id"].as_str().is_none_or(str::is_empty) {
        return Err(ApiError::bad("Missing required fields"));
    }
    let state = take(&session, AUTHENTICATE, None, Some(session_id)).ok_or_else(expired)?;
    let (id, passkey_id) = authenticate(&app, credential, state, None).await?;
    let response = crate::auth::login_success(&app.db()?, &session, id)?;
    session.put("passkeyId", json!(passkey_id));
    Ok(response)
}

fn step_up_error(message: &str, code: &str) -> ApiError {
    ApiError::json(
        StatusCode::BAD_REQUEST,
        json!({"error":message, "code":code}),
    )
}

pub async fn verify_reauth(
    app: &App,
    session: &Session,
    credential: &Value,
    session_id: &str,
) -> ApiResult<()> {
    let owner = Some(session.auth()?.id);
    let state = take(session, REAUTH, owner, Some(session_id)).ok_or_else(|| {
        step_up_error(
            "Invalid or expired passkey reauth challenge",
            "passkey_challenge_invalid",
        )
    })?;
    if credential["id"].as_str().is_none_or(str::is_empty) {
        return Err(step_up_error(
            "Missing passkey credential",
            "passkey_required",
        ));
    }
    authenticate(app, credential, state, owner).await?;
    Ok(())
}

async fn authenticate(
    app: &App,
    credential: &Value,
    state: Assertion,
    owner: Option<i64>,
) -> ApiResult<(i64, String)> {
    let invalid = || {
        if owner.is_some() {
            ApiError::json(
                StatusCode::UNAUTHORIZED,
                json!({"error":INVALID, "code":"passkey_invalid"}),
            )
        } else {
            ApiError::unauthorized(INVALID)
        }
    };
    let id = credential["id"].as_str().ok_or_else(invalid)?;
    let record = store::lookup(&app.db()?, id)?;
    let Some((user_id, key)) = record.filter(|(user, _)| owner.is_none_or(|id| id == *user)) else {
        return Err(if owner.is_some() {
            step_up_error("Passkey not found", "passkey_not_found")
        } else {
            invalid()
        });
    };
    let rp = RelyingParty::from_app(app)?;
    let credential = credential.clone();
    let (original, verified) = tokio::task::spawn_blocking(move || {
        let verified = rp.verify(credential, state, &key, user_id, owner.is_some());
        (key, verified)
    })
    .await?;
    let verified = verified.ok_or_else(invalid)?;
    let passkey_id = original["id"]
        .as_str()
        .filter(|id| !id.is_empty())
        .ok_or_else(invalid)?;
    if !store::advance(&mut app.db()?, user_id, &original, verified)? {
        return Err(invalid());
    }
    Ok((user_id, passkey_id.to_owned()))
}

async fn list(
    State(app): State<App>,
    Extension(session): Extension<Session>,
) -> ApiResult<Json<Value>> {
    let keys = store::list(&app.db()?, session.auth()?.id)?;
    let public: Vec<_> = keys
        .iter()
        .map(|key| json!({"id":key["id"], "name":key["name"], "created_at":key["created_at"]}))
        .collect();
    Ok(Json(json!({"passkeys": public})))
}

async fn remove(
    State(app): State<App>,
    Extension(session): Extension<Session>,
    Path(id): Path<String>,
) -> ApiResult<Json<Value>> {
    let user = session.auth()?;
    let key = store::remove(&mut app.db()?, user.id, &id)?;
    notify(&app, user, "passkeyDeleted", &key["name"]).await;
    Ok(Json(json!({"success":true})))
}

fn display_name(user: &User) -> &str {
    user.name
        .as_deref()
        .filter(|name| !name.is_empty())
        .unwrap_or(&user.email)
}

async fn notify(app: &App, user: &User, event: &str, name: &Value) {
    let details = json!({"userName": display_name(user), "passkeyName": name});
    if crate::notify::send(app, event, details).await.is_err() {
        tracing::warn!(event, "Could not send passkey notification");
    }
}
