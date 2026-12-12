//! Local credentials, password changes and second factors. Legacy bcrypt hashes,
//! Base32 TOTP secrets and one-time backup codes remain valid across upgrades.
mod mfa;
mod reauth;

use axum::{
    Extension, Json, Router,
    extract::State,
    http::StatusCode,
    routing::{get, post},
};
use rusqlite::{Connection, OptionalExtension, TransactionBehavior, params};
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use tokio::sync::Semaphore;

use crate::{ApiError, ApiResult, App, RequestInfo, Session, User};

pub fn routes() -> Router<App> {
    Router::new()
        .route("/api/auth-extended/login", post(login))
        .route("/api/auth-extended/change-password", post(change_password))
        .route("/api/auth-extended/mfa/setup", post(mfa::setup))
        .route(
            "/api/auth-extended/mfa/verify-setup",
            post(mfa::verify_setup),
        )
        .route("/api/auth-extended/mfa/disable", post(mfa::disable))
        .route(
            "/api/auth-extended/mfa/backup-codes",
            post(mfa::regenerate_codes),
        )
        .route("/api/auth-extended/user/methods", get(methods))
}

// Bound CPU-heavy work independently of the runtime's blocking pool. Move the
// permit into the blocking task so cancellation doesn't release it prematurely.
static PASSWORD_JOBS: Semaphore = Semaphore::const_new(4);
const BCRYPT_COST: u32 = 12;

async fn password_job<T: Send + 'static>(
    job: impl FnOnce() -> ApiResult<T> + Send + 'static,
) -> ApiResult<T> {
    let permit = PASSWORD_JOBS
        .acquire()
        .await
        .map_err(|_| ApiError::internal("Password service unavailable"))?;
    tokio::task::spawn_blocking(move || {
        let _permit = permit;
        job()
    })
    .await?
}

pub fn validate_password(password: &str) -> ApiResult<()> {
    if password.chars().count() < 8 || password.len() > 72 {
        return Err(ApiError::bad(
            "Password must be at least 8 characters and at most 72 bytes",
        ));
    }
    Ok(())
}

fn hash(value: &str) -> ApiResult<String> {
    bcrypt::hash(value, BCRYPT_COST).map_err(|_| ApiError::internal("Could not hash credential"))
}

pub async fn hash_password(password: &str) -> ApiResult<String> {
    validate_password(password)?;
    let password = password.to_owned();
    password_job(move || hash(&password)).await
}

async fn verify_password(password: &str, stored: Option<&str>) -> ApiResult<bool> {
    // Match the work of a password lookup even for unknown and OAuth-only users.
    // A dummy comparison can never authenticate an account.
    const DUMMY: &str = "$2b$12$par8GHGXKNxTERbds.WBpuGCslbhJBaLjEHUgRveH1XIixyZd6Zk.";
    let has_password = stored.is_some_and(|s| !s.is_empty());
    let digest = stored.filter(|s| !s.is_empty()).unwrap_or(DUMMY).to_owned();
    let bytes = password.as_bytes();
    // Match Node bcrypt for passwords created before the maximum was enforced.
    let password = bytes[..bytes.len().min(72)].to_vec();
    password_job(move || Ok(bcrypt::verify(password, &digest).unwrap_or(false) && has_password))
        .await
}

#[derive(PartialEq)]
struct Credentials {
    id: i64,
    password: Option<String>,
    mfa: bool,
    secret: Option<String>,
    codes: Option<String>,
}

impl Credentials {
    fn lookup(db: &Connection, id: Option<i64>, login: Option<&str>) -> ApiResult<Option<Self>> {
        db.query_row(
            "SELECT id, password_hash, mfa_enabled, totp_secret, backup_codes
             FROM users WHERE is_active = 1 AND status = 'active' AND (id = ?1 OR email = ?2)",
            params![id, login],
            |row| {
                Ok(Self {
                    id: row.get(0)?,
                    password: row.get(1)?,
                    mfa: row.get(2)?,
                    secret: row.get(3)?,
                    codes: row.get(4)?,
                })
            },
        )
        .optional()
        .map_err(Into::into)
    }

    fn active(db: &Connection, id: i64) -> ApiResult<Self> {
        Self::lookup(db, Some(id), None)?.ok_or_else(|| ApiError::unauthorized("Not authenticated"))
    }

    // A credential can change while a worker verifies a hash. Check again
    // within the write transaction before committing the protected operation.
    fn ensure_current(&self, db: &Connection) -> ApiResult<()> {
        if &Self::active(db, self.id)? != self {
            return Err(ApiError::conflict("Account changed. Please sign in again."));
        }
        Ok(())
    }
}

pub fn login_success(db: &Connection, session: &Session, user_id: i64) -> ApiResult<Json<Value>> {
    let user = crate::row(
        db,
        "UPDATE users SET last_login_at=CURRENT_TIMESTAMP
         WHERE id=? AND status='active' AND is_active=1 RETURNING id,email,name,picture",
        [user_id],
    )?
    .ok_or_else(|| ApiError::unauthorized("Invalid credentials"))?;
    session.login(user_id);
    Ok(Json(json!({"success":true, "user":user})))
}

fn notify_account(app: &App, event: &'static str, user: &User) {
    let app = app.clone();
    let details = json!({
        "userName": user.name.as_deref().filter(|s| !s.is_empty()).unwrap_or(&user.email),
        "userEmail": user.email,
    });
    tokio::spawn(async move {
        let _ = crate::notify::send(&app, event, details).await;
    });
}

fn failed_login(app: &App, login: &str, ip: &str) {
    let app = app.clone();
    let email = login.to_owned();
    let ip = ip.to_owned();
    tracing::warn!("Failed login attempt");
    tokio::spawn(async move {
        let location = crate::telemetry::geoip(&app, &ip).await;
        let details = json!({"userEmail":email, "ipAddress":ip, "location":location});
        let _ = crate::notify::send(&app, "failedLoginAttempts", details).await;
    });
}

fn nonempty(value: &Value) -> Option<&str> {
    value.as_str().filter(|s| !s.is_empty())
}

async fn login(
    State(app): State<App>,
    Extension(session): Extension<Session>,
    Extension(info): Extension<RequestInfo>,
    Json(input): Json<Value>,
) -> ApiResult<Json<Value>> {
    let identifier = if input["username"].is_null() {
        &input["email"]
    } else {
        &input["username"]
    };
    let login = identifier.as_str().unwrap_or_default().trim();
    let password = nonempty(&input["password"]);
    if login.is_empty() || login.chars().count() > 254 || password.is_none() {
        return Err(ApiError::bad("Missing username or password"));
    }
    let user = Credentials::lookup(&app.db()?, None, Some(login))?;
    let digest = user.as_ref().and_then(|u| u.password.as_deref());
    if !verify_password(password.unwrap_or_default(), digest).await? {
        failed_login(&app, login, &info.ip);
        return Err(ApiError::unauthorized("Invalid credentials"));
    }
    let user = user.ok_or_else(|| ApiError::unauthorized("Invalid credentials"))?;
    let proof = if user.mfa {
        let token = nonempty(&input["mfaToken"]).ok_or_else(|| {
            ApiError::json(
                StatusCode::UNAUTHORIZED,
                json!({"requiresMFA":true, "message":"MFA verification required"}),
            )
        })?;
        mfa::check_limit(&app.db()?, user.id)?;
        Some(mfa::verify_login(&user, token).await?)
    } else {
        None
    };

    let mut db = app.db()?;
    let tx = db.transaction_with_behavior(TransactionBehavior::Immediate)?;
    user.ensure_current(&tx)?;
    if let Some(proof) = proof {
        let valid = mfa::record_attempt(&tx, user.id, &info.ip, proof)?;
        if !valid {
            tx.commit()?;
            failed_login(&app, login, &info.ip);
            return Err(ApiError::unauthorized("Invalid MFA token"));
        }
    }
    let response = login_success(&tx, &session, user.id)?;
    // The session is persisted after this transaction. Refuse to resurrect it
    // if its credentials were reset before the middleware can save the cookie.
    session.put("issueMfa", json!(user.mfa));
    if let Some(digest) = &user.password {
        session.put(
            "credentialStamp",
            json!(hex::encode(Sha256::digest(digest.as_bytes()))),
        );
    }
    if let Err(err) = tx.commit() {
        session.logout();
        return Err(err.into());
    }
    Ok(response)
}

async fn change_password(
    State(app): State<App>,
    Extension(session): Extension<Session>,
    Json(input): Json<Value>,
) -> ApiResult<Json<Value>> {
    let user = session.auth()?;
    let (Some(current), Some(new)) = (
        nonempty(&input["currentPassword"]),
        nonempty(&input["newPassword"]),
    ) else {
        return Err(ApiError::bad("Missing required fields"));
    };
    let credentials = Credentials::active(&app.db()?, user.id)?;
    if !verify_password(current, credentials.password.as_deref()).await? {
        return Err(ApiError::unauthorized("Current password is incorrect"));
    }
    let digest = hash_password(new).await?;
    let mut db = app.db()?;
    let tx = db.transaction_with_behavior(TransactionBehavior::Immediate)?;
    credentials.ensure_current(&tx)?;
    tx.execute(
        "UPDATE users SET password_hash=?, password_reset_token=NULL,
         password_reset_expires_at=NULL, updated_at=CURRENT_TIMESTAMP WHERE id=?",
        params![digest, user.id],
    )?;
    crate::session::invalidate(&tx, user.id)?;
    tx.commit()?;
    session.logout();
    notify_account(&app, "passwordChanged", user);
    Ok(Json(json!({"success":true, "requiresReauth":true})))
}

pub fn disable_mfa(db: &Connection, user_id: i64) -> ApiResult<()> {
    let changed = db.execute(
        "UPDATE users SET mfa_enabled=0, totp_secret=NULL, backup_codes=NULL,
         password_reset_token=NULL, password_reset_expires_at=NULL, updated_at=CURRENT_TIMESTAMP
         WHERE id=? AND is_active=1 AND status='active'",
        [user_id],
    )?;
    if changed != 1 {
        return Err(ApiError::conflict("Could not disable MFA"));
    }
    Ok(())
}

fn json_array(raw: &Value) -> ApiResult<Vec<Value>> {
    match raw.as_str() {
        Some(text) if !text.is_empty() => Ok(serde_json::from_str(text)?),
        _ => Ok(Vec::new()),
    }
}

async fn methods(
    State(app): State<App>,
    Extension(session): Extension<Session>,
) -> ApiResult<Json<Value>> {
    let id = session.auth()?.id;
    let user = crate::row(
        &app.db()?,
        "SELECT auth_methods,mfa_enabled,passkeys,password_hash,google_id
         FROM users WHERE id=? AND is_active=1 AND status='active'",
        [id],
    )?
    .ok_or_else(|| ApiError::unauthorized("Not authenticated"))?;
    Ok(Json(json!({
        "authMethods": json_array(&user["auth_methods"])?,
        "mfaEnabled": user["mfa_enabled"].as_i64() == Some(1),
        "passkeyCount": json_array(&user["passkeys"])?.len(),
        "hasPassword": nonempty(&user["password_hash"]).is_some(),
        "hasGoogleLinked": nonempty(&user["google_id"]).is_some(),
    })))
}

#[cfg(test)]
mod tests;
