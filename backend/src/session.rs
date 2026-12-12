//! Opaque, host-only browser cookies. Only a keyed digest of the bearer token
//! lives in SQLite. Rotating the configured secret invalidates older cookies.
use crate::{ApiError, ApiResult, App, RequestInfo, random_hex};
use axum::{
    extract::{Request, State},
    http::{HeaderMap, HeaderValue, header},
    middleware::Next,
    response::{IntoResponse, Response},
};
use chrono::{DateTime, Duration, SecondsFormat, Utc};
use hmac::{Hmac, Mac};
use rusqlite::{Connection, OptionalExtension, TransactionBehavior, params};
use serde::{Deserialize, Serialize};
use serde_json::{Map, Value, json};
use sha2::{Digest, Sha256};
use std::collections::HashSet;
use std::sync::{Arc, Mutex};

const COOKIE: &str = "connect.sid";
const LIFETIME: Duration = Duration::hours(24);
// Avoid writing SQLite, or sending a new cookie, for every image in an album.
const RENEW_INTERVAL: Duration = Duration::minutes(5);

#[derive(Clone)]
pub struct User {
    pub id: i64,
    pub email: String,
    pub role: String,
    pub name: Option<String>,
    pub profile: Value,
}

#[derive(Default, Serialize, Deserialize)]
struct Record {
    #[serde(rename = "userId")]
    user_id: Option<i64>,
    values: Map<String, Value>,
}

struct Existing {
    sid: String,
    token: String,
    renew: bool,
    secure: bool,
}

#[derive(Default, PartialEq)]
enum Action {
    #[default]
    Keep,
    Login,
    Logout,
}

#[derive(Default)]
struct Changes {
    action: Action,
    record: Record,
    dirty: HashSet<String>,
}

#[derive(Clone)]
pub struct Session {
    pub user: Option<User>,
    app: App,
    existing: Option<Arc<Existing>>,
    changes: Arc<Mutex<Changes>>,
}

impl Session {
    pub(crate) fn anonymous(app: App) -> Self {
        Self {
            user: None,
            app,
            existing: None,
            changes: Arc::default(),
        }
    }

    pub fn auth(&self) -> ApiResult<&User> {
        self.user
            .as_ref()
            .filter(|_| self.changes.lock().unwrap().action == Action::Keep)
            .ok_or_else(|| ApiError::unauthorized("Not authenticated"))
    }

    pub fn admin(&self) -> ApiResult<&User> {
        self.require_role(&["admin"])
    }

    pub fn manager(&self) -> ApiResult<&User> {
        self.require_role(&["admin", "manager"])
    }

    fn require_role(&self, roles: &[&str]) -> ApiResult<&User> {
        let user = self.auth()?;
        if roles.contains(&user.role.as_str()) {
            Ok(user)
        } else {
            Err(ApiError::forbidden(
                "Access denied - insufficient privileges",
            ))
        }
    }

    /// Long-lived streams should stop when the client loses access, even if
    /// their initial request was made before a password or permission change.
    fn active_role(&self, roles: &[&str]) -> bool {
        let Some(old) = self.existing.as_ref() else {
            return false;
        };
        if self.require_role(roles).is_err() {
            return false;
        }
        Self::load(self.app.clone(), old.token.clone(), old.secure)
            .is_ok_and(|fresh| fresh.require_role(roles).is_ok())
    }

    pub fn active_manager(&self) -> bool {
        self.active_role(&["admin", "manager"])
    }

    pub fn active_admin(&self) -> bool {
        self.active_role(&["admin"])
    }

    /// Login always replaces the previous ID and discards pre-login data.
    pub fn login(&self, user_id: i64) {
        let mut changes = Changes {
            action: Action::Login,
            ..Changes::default()
        };
        changes.record.user_id = Some(user_id);
        changes.record.values.insert(
            "authenticatedAt".into(),
            json!(Utc::now().timestamp_millis()),
        );
        *self.changes.lock().unwrap() = changes;
    }

    pub fn logout(&self) {
        *self.changes.lock().unwrap() = Changes {
            action: Action::Logout,
            ..Changes::default()
        };
    }

    /// Self-service changes to MFA can preserve the authenticated device.
    pub fn invalidate_others(&self, db: &Connection, user_id: i64) -> ApiResult<()> {
        if self.auth()?.id != user_id {
            return Err(ApiError::forbidden("Account mismatch"));
        }
        let old = self
            .existing
            .as_ref()
            .ok_or_else(|| ApiError::unauthorized("Missing session"))?;
        if !read_record(db, &old.sid)?.is_some_and(|(record, _)| record.user_id == Some(user_id)) {
            return Err(ApiError::unauthorized("Expired session"));
        }
        revoke(db, user_id, Some(&old.sid))
    }

    pub fn get(&self, key: &str) -> Option<Value> {
        self.changes.lock().unwrap().record.values.get(key).cloned()
    }

    pub fn put(&self, key: &str, value: Value) {
        let mut changes = self.changes.lock().unwrap();
        changes.record.values.insert(key.to_owned(), value);
        changes.dirty.insert(key.to_owned());
    }

    /// Claim persisted challenges before returning them. Simultaneous callbacks
    /// cannot both consume the same nonce, even if they loaded the same snapshot.
    pub fn take(&self, key: &str) -> Option<Value> {
        let mut changes = self.changes.lock().unwrap();
        let value = changes.record.values.remove(key)?;
        if changes.action == Action::Keep && !changes.dirty.contains(key) {
            let sid = &self.existing.as_ref()?.sid;
            let claimed = self
                .app
                .db()
                .and_then(|mut db| claim(&mut db, sid, key, &value));
            if !matches!(claimed, Ok(true)) {
                return None;
            }
        }
        Some(value)
    }

    fn load(app: App, token: String, secure: bool) -> ApiResult<Self> {
        let config = app.config();
        let sid = storage_key(&config, &token, secure)?;
        let db = app.db()?;
        let Some((record, expires)) = read_record(&db, &sid)? else {
            return Ok(Self::anonymous(app));
        };
        let user = account(&db, &record, &config)?;
        if record.user_id.is_some() && user.is_none() {
            db.execute("DELETE FROM sessions WHERE sid=?1", [&sid])?;
            return Ok(Self::anonymous(app));
        }
        let renew = expires <= Utc::now() + LIFETIME - RENEW_INTERVAL;
        Ok(Self {
            app,
            user,
            existing: Some(Arc::new(Existing {
                sid,
                token,
                renew,
                secure,
            })),
            changes: Arc::new(Mutex::new(Changes {
                record,
                ..Changes::default()
            })),
        })
    }

    fn needs_save(&self) -> bool {
        let changes = self.changes.lock().unwrap();
        changes.action != Action::Keep
            || !changes.dirty.is_empty()
            || self.existing.as_ref().is_some_and(|old| old.renew)
    }

    fn save(&self, secure: bool) -> ApiResult<Option<HeaderValue>> {
        let mut changes = self.changes.lock().unwrap();
        let mut db = self.app.db()?;
        let tx = db.transaction_with_behavior(TransactionBehavior::Immediate)?;
        let now = Utc::now();
        let expire = timestamp(now + LIFETIME);
        tx.execute("DELETE FROM sessions WHERE expire <= ?1", [timestamp(now)])?;
        let old = self.existing.as_deref();
        if changes.action != Action::Keep {
            if let Some(old) = old {
                tx.execute("DELETE FROM sessions WHERE sid=?1", [&old.sid])?;
            }
            if changes.action == Action::Logout {
                tx.commit()?;
                return Ok(Some(cookie("", secure)));
            }
        } else if let Some(old) = old {
            // Merge just this request's edits. Never reinsert a session deleted
            // by another request (password reset, account deletion or logout).
            let Some((mut current, _)) = read_record(&tx, &old.sid)? else {
                return Ok(None);
            };
            for key in &changes.dirty {
                if let Some(value) = changes.record.values.get(key) {
                    current.values.insert(key.clone(), value.clone());
                } else {
                    current.values.remove(key);
                }
            }
            tx.execute(
                "UPDATE sessions SET sess=?1, expire=?2 WHERE sid=?3",
                params![serde_json::to_string(&current)?, expire, old.sid],
            )?;
            tx.commit()?;
            return Ok(Some(cookie(&old.token, secure)));
        }

        let config = self.app.config();
        if changes.record.user_id.is_some() {
            let user = account(&tx, &changes.record, &config)?
                .ok_or_else(|| ApiError::unauthorized("Account unavailable"))?;
            // A password-only sign-in started before MFA activation must not
            // bypass the new requirement. Check this only at cookie issuance.
            if let Some(expected) = changes.record.values.get("issueMfa")
                && expected != &user.profile["mfa_enabled"]
            {
                return Err(ApiError::unauthorized(
                    "Account changed. Please sign in again.",
                ));
            }
            changes.record.values.remove("issueMfa");
        }
        if changes.record.user_id.is_none() && changes.record.values.is_empty() {
            return Ok(None);
        }
        let token = random_hex(32);
        let sid = storage_key(&config, &token, secure)?;
        tx.execute(
            "INSERT INTO sessions(sid,sess,expire) VALUES (?1,?2,?3)",
            params![sid, serde_json::to_string(&changes.record)?, expire],
        )?;
        tx.commit()?;
        Ok(Some(cookie(&token, secure)))
    }
}

/// Participate in the caller's transaction, e.g. the password reset itself.
pub fn invalidate(db: &Connection, user_id: i64) -> ApiResult<()> {
    revoke(db, user_id, None)
}

fn revoke(db: &Connection, user_id: i64, except: Option<&str>) -> ApiResult<()> {
    db.execute(
        "DELETE FROM sessions
         WHERE CASE WHEN json_valid(sess) THEN json_extract(sess, '$.userId') END = ?1
           AND (?2 IS NULL OR sid <> ?2)",
        params![user_id, except],
    )?;
    Ok(())
}

fn timestamp(value: DateTime<Utc>) -> String {
    value.to_rfc3339_opts(SecondsFormat::Millis, true)
}

fn read_record(db: &Connection, sid: &str) -> ApiResult<Option<(Record, DateTime<Utc>)>> {
    let row = db
        .query_row(
            "SELECT sess, expire FROM sessions WHERE sid = ?1",
            [sid],
            |row| Ok((row.get::<_, String>(0)?, row.get::<_, String>(1)?)),
        )
        .optional()?;
    let Some((raw, expiry)) = row else {
        return Ok(None);
    };
    let Ok(expiry) = expiry.parse::<DateTime<Utc>>() else {
        return Ok(None);
    };
    if expiry <= Utc::now() {
        return Ok(None);
    }
    Ok(serde_json::from_str(&raw)
        .ok()
        .map(|record| (record, expiry)))
}

fn claim(db: &mut Connection, sid: &str, key: &str, expected: &Value) -> ApiResult<bool> {
    let tx = db.transaction_with_behavior(TransactionBehavior::Immediate)?;
    let Some((mut record, _)) = read_record(&tx, sid)? else {
        return Ok(false);
    };
    if record.values.remove(key).as_ref() != Some(expected) {
        return Ok(false);
    }
    tx.execute(
        "UPDATE sessions SET sess=?1 WHERE sid=?2",
        params![serde_json::to_string(&record)?, sid],
    )?;
    tx.commit()?;
    Ok(true)
}

fn account(db: &Connection, record: &Record, config: &Value) -> ApiResult<Option<User>> {
    let Some(id) = record.user_id else {
        return Ok(None);
    };
    let passkey = match record.values.get("passkeyId") {
        Some(Value::String(id)) if !id.is_empty() => Some(id.as_str()),
        Some(_) => return Ok(None),
        None => None,
    };
    // Roles, account status and OAuth authorization are always read live. Only
    // public fields are projected into the profile returned by /auth/status.
    let user = db.query_row(
        "SELECT email, name, picture, role, mfa_enabled, auth_methods, google_id,
                CASE WHEN json_valid(passkeys) THEN json_array_length(passkeys) ELSE 0 END,
                password_hash
         FROM users WHERE id=?1 AND is_active=1 AND status='active'
           AND (?2 IS NULL OR CASE WHEN json_valid(passkeys) THEN EXISTS (
             SELECT 1 FROM json_each(passkeys) AS entry
             WHERE entry.type='object' AND json_extract(entry.value, '$.id')=?2
           ) ELSE 0 END)",
        params![id,passkey], |row| {
            let email: String = row.get(0)?;
            let name: Option<String> = row.get(1)?;
            let picture: Option<String> = row.get(2)?;
            let role: String = row.get(3)?;
            let mfa_enabled: bool = row.get(4)?;
            let auth_methods: Vec<String> = serde_json::from_str(&row.get::<_, String>(5)?).unwrap_or_default();
            let google_id: Option<String> = row.get(6)?;
            let count: i64 = row.get(7)?;
            let password_hash: Option<String> = row.get(8)?;
            let profile = json!({
                "id": id, "email": email, "name": name, "picture": picture,
                "role": role, "is_active": true, "mfa_enabled": mfa_enabled,
                "passkey_enabled": count > 0, "passkey_count": count, "auth_methods": auth_methods
            });
            Ok((User { id, email, name, role, profile }, google_id, password_hash))
        }
    ).optional()?;
    let Some((user, google_id, password_hash)) = user else {
        return Ok(None);
    };
    // A reset can race the interval between verifying credentials in the
    // login handler and committing its session in the response middleware.
    if let Some(stamp) = record.values.get("credentialStamp") {
        let Some(hash) = password_hash.filter(|hash| !hash.is_empty()) else {
            return Ok(None);
        };
        if stamp != &hex::encode(Sha256::digest(hash.as_bytes())) {
            return Ok(None);
        }
    }
    if let Some(identity) = record.values.get("googleIdentity")
        && !crate::oauth::session_allowed(config, identity, &user.email, google_id.as_deref())
    {
        return Ok(None);
    }
    Ok(Some(user))
}

fn storage_key(config: &Value, token: &str, secure: bool) -> ApiResult<String> {
    let secret = config
        .pointer("/environment/auth/sessionSecret")
        .and_then(Value::as_str)
        .filter(|v| !v.trim().is_empty())
        .ok_or_else(|| ApiError::internal("Session secret not configured"))?;
    let mut mac = Hmac::<Sha256>::new_from_slice(secret.as_bytes())
        .map_err(|_| ApiError::internal("Invalid session key"))?;
    mac.update(b"galleria-session-v1");
    mac.update(&[secure as u8]);
    mac.update(token.as_bytes());
    Ok(hex::encode(mac.finalize().into_bytes()))
}

fn request_token(headers: &HeaderMap) -> Option<String> {
    headers
        .get_all(header::COOKIE)
        .iter()
        .filter_map(|h| h.to_str().ok())
        .flat_map(|h| h.split(';'))
        .filter_map(|entry| entry.trim().split_once('='))
        .find(|(name, token)| {
            *name == COOKIE && token.len() == 64 && token.bytes().all(|b| b.is_ascii_hexdigit())
        })
        .map(|(_, token)| token.to_owned())
}

fn cookie(token: &str, secure: bool) -> HeaderValue {
    let age = if token.is_empty() {
        0
    } else {
        LIFETIME.num_seconds()
    };
    let tls = if secure { "; Secure" } else { "" };
    HeaderValue::from_str(&format!(
        "{COOKIE}={token}; Path=/; Max-Age={age}; HttpOnly; SameSite=Lax{tls}"
    ))
    .expect("hex cookie is a valid header")
}

pub async fn middleware(State(app): State<App>, req: Request, next: Next) -> Response {
    run(app, req, next).await.into_response()
}

async fn run(app: App, mut req: Request, next: Next) -> ApiResult<Response> {
    let secure = req
        .extensions()
        .get::<RequestInfo>()
        .is_some_and(|info| info.secure);
    // Public, versioned assets must not renew sessions and become uncacheable.
    let path = req.uri().path();
    let public_asset = matches!(path, "/photos/avatar.png" | "/photos/avatar-header.webp")
        || path.starts_with("/assets/");
    let session = if !public_asset && let Some(token) = request_token(req.headers()) {
        tokio::task::spawn_blocking(move || Session::load(app, token, secure)).await??
    } else {
        Session::anonymous(app)
    };
    req.extensions_mut().insert(session.clone());
    let mut response = next.run(req).await;
    // Never publish a login if its handler's database transaction failed.
    if !response.status().is_success()
        && !response.status().is_redirection()
        && session.changes.lock().unwrap().action == Action::Login
    {
        return Ok(response);
    }
    if session.needs_save()
        && let Some(value) = tokio::task::spawn_blocking(move || session.save(secure)).await??
    {
        response.headers_mut().append(header::SET_COOKIE, value);
        response.headers_mut().insert(
            header::CACHE_CONTROL,
            HeaderValue::from_static("private, no-store"),
        );
    }
    Ok(response)
}

#[cfg(test)]
mod tests;
