//! Login discovery, session logout and Google's authorization-code flow.
use crate::{ApiError, ApiResult, App, Session, random_hex};
use axum::{
    Extension, Json, Router,
    extract::{Query, State, rejection::QueryRejection},
    http::{HeaderMap, HeaderValue, StatusCode, header},
    middleware::map_response,
    response::{IntoResponse, Response},
    routing::{get, post},
};
use base64::{Engine, engine::general_purpose::URL_SAFE_NO_PAD};
use chrono::Utc;
use rusqlite::{Connection, TransactionBehavior, params};
use serde::Deserialize;
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use std::time::Duration;
use subtle::ConstantTimeEq;
use url::Url;

const GOOGLE_AUTHORIZE: &str = "https://accounts.google.com/o/oauth2/v2/auth";
const GOOGLE_TOKEN: &str = "https://oauth2.googleapis.com/token";
const GOOGLE_PROFILE: &str = "https://openidconnect.googleapis.com/v1/userinfo";
const PENDING: &str = "googleOAuth";
const MAX_AGE: i64 = 600;
const TIMEOUT: Duration = Duration::from_secs(10);

pub fn routes() -> Router<App> {
    Router::new()
        .route("/api/auth/status", get(status))
        .route("/api/auth/logout", post(logout))
        .route("/api/auth/logout-redirect", get(logout_redirect))
        .route("/api/auth/google", get(start))
        .route("/api/auth/google/callback", get(callback))
        .layer(map_response(private_response))
}

async fn private_response(mut response: Response) -> Response {
    let headers = response.headers_mut();
    headers.insert(
        header::CACHE_CONTROL,
        HeaderValue::from_static("private, no-store"),
    );
    headers.insert(
        header::REFERRER_POLICY,
        HeaderValue::from_static("no-referrer"),
    );
    response
}

fn redirect(location: &str) -> ApiResult<Response> {
    let location =
        HeaderValue::from_str(location).map_err(|_| ApiError::internal("Invalid redirect URL"))?;
    Ok((StatusCode::FOUND, [(header::LOCATION, location)]).into_response())
}

fn methods(db: &Connection) -> rusqlite::Result<(bool, bool)> {
    // Avoid reading password hashes, passkey material, or recovery codes into the response layer.
    db.query_row(
        "SELECT EXISTS(SELECT 1 FROM users WHERE is_active=1 AND status='active'
                  AND CASE WHEN json_valid(passkeys) THEN json_array_length(passkeys)>0 ELSE 0 END),
                EXISTS(SELECT 1 FROM users WHERE is_active=1 AND status='active'
                  AND length(trim(password_hash))>0)",
        [],
        |row| Ok((row.get(0)?, row.get(1)?)),
    )
}

async fn status(
    State(app): State<App>,
    Extension(session): Extension<Session>,
) -> ApiResult<Json<Value>> {
    if let Some(user) = &session.user {
        return Ok(Json(json!({"authenticated": true, "user": user.profile})));
    }
    let google = google_credentials(&app.config()).is_some();
    let (passkey, password) = methods(&app.db()?)?;
    Ok(Json(json!({
        "authenticated":false,
        "googleOAuthEnabled":google,
        "availableAuthMethods":{"google":google,"passkey":passkey,"password":password}
    })))
}

async fn logout(Extension(session): Extension<Session>) -> Json<Value> {
    session.logout();
    Json(json!({"success":true}))
}

async fn logout_redirect(
    Extension(session): Extension<Session>,
    headers: HeaderMap,
) -> ApiResult<Response> {
    if headers
        .get("sec-fetch-site")
        .is_some_and(|v| v.as_bytes().eq_ignore_ascii_case(b"cross-site"))
    {
        return Err(ApiError::forbidden("Forbidden"));
    }
    session.logout();
    redirect("/")
}

fn google_credentials(config: &Value) -> Option<(&str, &str)> {
    let google = &config["environment"]["auth"]["google"];
    let id = google["clientId"].as_str()?.trim();
    let secret = google["clientSecret"].as_str()?.trim();
    (google["enabled"] == true && !id.is_empty() && !secret.is_empty()).then_some((id, secret))
}

fn allowed_email(config: &Value, email: &str) -> bool {
    google_credentials(config).is_some()
        && config["environment"]["auth"]["authorizedEmails"]
            .as_array()
            .is_some_and(|list| {
                list.iter()
                    .filter_map(Value::as_str)
                    .any(|entry| entry.trim().eq_ignore_ascii_case(email))
            })
}

/// Revalidate the binding on every request. Local sign-ins are unaffected when
/// the Google integration is turned off or an email is removed from its list.
pub(crate) fn session_allowed(
    config: &Value,
    identity: &Value,
    email: &str,
    google_id: Option<&str>,
) -> bool {
    google_id.is_some_and(|id| !id.is_empty() && identity["id"] == id)
        && identity["email"] == email
        && !email.is_empty()
        && allowed_email(config, email)
}

#[derive(PartialEq)]
struct Google {
    client_id: String,
    secret: String,
    redirect_uri: String,
}

impl Google {
    fn configured(app: &App) -> ApiResult<Self> {
        let config = app.config();
        let unavailable = || ApiError::not_found("Google login is unavailable");
        let (id, secret) = google_credentials(&config).ok_or_else(unavailable)?;
        let api = app.api_url();
        let origin = if api.is_empty() { app.site_url() } else { api };
        if origin.is_empty() {
            return Err(unavailable());
        }
        Ok(Self {
            client_id: id.to_owned(),
            secret: secret.to_owned(),
            redirect_uri: format!("{origin}/api/auth/google/callback"),
        })
    }

    fn authorization(&self) -> ApiResult<(Url, Value)> {
        let state = random_hex(32);
        let verifier = random_hex(32);
        let challenge = URL_SAFE_NO_PAD.encode(Sha256::digest(verifier.as_bytes()));
        let mut url =
            Url::parse(GOOGLE_AUTHORIZE).map_err(|_| ApiError::internal("Invalid provider URL"))?;
        url.query_pairs_mut()
            .append_pair("client_id", &self.client_id)
            .append_pair("redirect_uri", &self.redirect_uri)
            .append_pair("response_type", "code")
            .append_pair("scope", "openid profile email")
            .append_pair("state", &state)
            .append_pair("code_challenge", &challenge)
            .append_pair("code_challenge_method", "S256");
        Ok((
            url,
            json!({
                "state":state, "verifier":verifier, "issued":Utc::now().timestamp(),
                "client":self.client_id, "redirect":self.redirect_uri
            }),
        ))
    }

    fn verifier<'a>(&self, pending: &'a Value, state: &str, now: i64) -> Option<&'a str> {
        let issued = pending["issued"].as_i64()?;
        let saved = pending["state"].as_str()?;
        if !(0..MAX_AGE).contains(&now.checked_sub(issued)?)
            || state.len() != 64
            || !bool::from(state.as_bytes().ct_eq(saved.as_bytes()))
            || pending["client"] != self.client_id
            || pending["redirect"] != self.redirect_uri
        {
            return None;
        }
        pending["verifier"].as_str().filter(|s| s.len() == 64)
    }
}

async fn start(
    State(app): State<App>,
    Extension(session): Extension<Session>,
) -> ApiResult<Response> {
    let (url, pending) = Google::configured(&app)?.authorization()?;
    session.put(PENDING, pending);
    redirect(url.as_str())
}

#[derive(Deserialize)]
struct Callback {
    state: String,
    code: Option<String>,
    error: Option<String>,
    iss: Option<String>,
}

#[derive(Deserialize)]
struct AccessToken {
    access_token: String,
}

#[derive(Deserialize)]
struct GoogleProfile {
    sub: String,
    email: Option<String>,
    email_verified: Option<bool>,
    name: Option<String>,
    picture: Option<String>,
}

// All sensitive values stay in the server-to-server request body or header.
// The shared client forbids redirects. Only trust Google's own UserInfo
// response, never an identity, token, or email supplied by the browser.
async fn fetch_profile(
    client: &reqwest::Client,
    google: &Google,
    code: &str,
    verifier: &str,
    (token_url, profile_url): (&str, &str),
) -> Result<GoogleProfile, &'static str> {
    let response = client
        .post(token_url)
        .timeout(TIMEOUT)
        .form(&[
            ("grant_type", "authorization_code"),
            ("code", code),
            ("code_verifier", verifier),
            ("client_id", google.client_id.as_str()),
            ("client_secret", google.secret.as_str()),
            ("redirect_uri", google.redirect_uri.as_str()),
        ])
        .send()
        .await
        .map_err(|_| "failed")?;
    if !response.status().is_success() {
        return Err("failed");
    }
    let token: AccessToken = response.json().await.map_err(|_| "failed")?;
    if token.access_token.is_empty() {
        return Err("failed");
    }
    let profile = client
        .get(profile_url)
        .timeout(TIMEOUT)
        .bearer_auth(token.access_token)
        .send()
        .await
        .map_err(|_| "failed")?;
    if !profile.status().is_success() {
        return Err("failed");
    }
    profile.json().await.map_err(|_| "failed")
}

async fn complete(
    app: &App,
    session: &Session,
    google: &Google,
    query: Result<Query<Callback>, QueryRejection>,
) -> Result<(), &'static str> {
    let Query(callback) = query.map_err(|_| "failed")?;
    let pending = session.get(PENDING).ok_or("failed")?;
    let verifier = google
        .verifier(&pending, &callback.state, Utc::now().timestamp())
        .ok_or("failed")?;
    // Consume atomically only after matching state so an unrelated callback
    // cannot invalidate a login in progress.
    if session.take(PENDING).as_ref() != Some(&pending) {
        return Err("failed");
    }
    if callback.error.is_some()
        || callback
            .iss
            .as_deref()
            .is_some_and(|iss| iss != "https://accounts.google.com")
    {
        return Err("failed");
    }
    let code = callback.code.filter(|v| !v.is_empty()).ok_or("failed")?;
    let profile = fetch_profile(
        &app.client,
        google,
        &code,
        verifier,
        (GOOGLE_TOKEN, GOOGLE_PROFILE),
    )
    .await?;

    // An operator may have revoked access during the round trip.
    let _settings = app.config_lock.lock().await;
    if Google::configured(app).as_ref().ok() != Some(google) {
        return Err("unauthorized");
    }
    let (id, email) = link_account(
        &mut app.db().map_err(|_| "failed")?,
        &app.config(),
        &profile,
    )?;
    session.login(id);
    session.put("googleIdentity", json!({"id": profile.sub, "email":email}));
    Ok(())
}

async fn callback(
    State(app): State<App>,
    Extension(session): Extension<Session>,
    query: Result<Query<Callback>, QueryRejection>,
) -> ApiResult<Response> {
    let google = Google::configured(&app)?;
    let result = complete(&app, &session, &google, query).await;
    let frontend = app.site_url();
    let location = match result {
        Ok(()) => format!("{frontend}/admin"),
        Err(reason) => format!("{frontend}/auth/error?reason={reason}"),
    };
    crate::telemetry::login(&app, result.is_ok(), result.err());
    redirect(&location)
}

/// Authorize and bind a verified Google subject in one write transaction.
/// The allow-list is not a grant of admin rights. New accounts start as viewers.
fn link_account(
    db: &mut Connection,
    config: &Value,
    profile: &GoogleProfile,
) -> Result<(i64, String), &'static str> {
    let address = profile
        .email
        .as_deref()
        .filter(|s| !s.trim().is_empty())
        .ok_or("no_email")?;
    if profile.sub.trim().is_empty()
        || profile.email_verified != Some(true)
        || !allowed_email(config, address)
    {
        return Err("unauthorized");
    }
    let picture = profile
        .picture
        .as_deref()
        .filter(|url| url.starts_with("https://"));
    let name = profile.name.as_deref().filter(|s| !s.trim().is_empty());
    let tx = db
        .transaction_with_behavior(TransactionBehavior::Immediate)
        .map_err(|_| "failed")?;
    // Look up disabled and invited accounts too. They must never be bypassed
    // by creating a new row for another casing of the same email address.
    let matches = crate::rows(
        &tx,
        "SELECT id,email,google_id,auth_methods,is_active,status FROM users
         WHERE google_id=?1 OR email=?2 COLLATE NOCASE LIMIT 2",
        params![profile.sub, address],
    )
    .map_err(|_| "failed")?;

    let (id, email) = match matches.as_slice() {
        [] => {
            tx.execute(
                r#"INSERT INTO users (email,google_id,name,picture,auth_methods,email_verified,role,status)
                   VALUES (?1,?2,?3,?4,'["google"]',1,'viewer','active')"#,
                params![address,profile.sub,name,picture],
            ).map_err(|_| "failed")?;
            (tx.last_insert_rowid(), address.to_owned())
        }
        [user] => {
            let email = user["email"].as_str().ok_or("failed")?;
            if !email.eq_ignore_ascii_case(address)
                || user["is_active"] != 1
                || user["status"] != "active"
            {
                return Err("unauthorized");
            }
            let id = user["id"].as_i64().ok_or("failed")?;
            if user["google_id"].is_null() {
                let mut auth_methods: Vec<String> =
                    serde_json::from_str(user["auth_methods"].as_str().ok_or("failed")?)
                        .map_err(|_| "failed")?;
                if !auth_methods.iter().any(|s| s == "google") {
                    auth_methods.push("google".into());
                }
                let methods = serde_json::to_string(&auth_methods).map_err(|_| "failed")?;
                let changed = tx
                    .execute(
                        "UPDATE users SET google_id=?1,auth_methods=?2,name=coalesce(?3,name),
                        picture=coalesce(?4,picture),email_verified=1,updated_at=CURRENT_TIMESTAMP
                     WHERE id=?5 AND google_id IS NULL AND is_active=1 AND status='active'",
                        params![profile.sub, methods, name, picture, id],
                    )
                    .map_err(|_| "failed")?;
                if changed != 1 {
                    return Err("unauthorized");
                }
            } else if user["google_id"] != profile.sub {
                return Err("unauthorized");
            }
            (id, email.to_owned())
        }
        // Ambiguous addresses and conflicts between subject and email fail closed.
        _ => return Err("unauthorized"),
    };
    tx.execute(
        "UPDATE users SET last_login_at=CURRENT_TIMESTAMP WHERE id=?1",
        [id],
    )
    .map_err(|_| "failed")?;
    tx.commit().map_err(|_| "failed")?;
    Ok((id, email))
}

#[cfg(test)]
mod tests;
