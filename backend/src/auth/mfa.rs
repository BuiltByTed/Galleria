//! TOTP enrollment and recovery. Enrollment secrets and raw backup codes are
//! kept only in process memory while the user confirms the authenticator.
use super::{Credentials, hash, nonempty, notify_account, password_job, reauth};
use crate::{ApiError, ApiResult, App, Session, encoded, random_hex};
use axum::{Extension, Json, extract::State, http::StatusCode};
use base64::{Engine, engine::general_purpose::STANDARD};
use chrono::Utc;
use data_encoding::BASE32_NOPAD;
use hmac::{Hmac, Mac};
use image::{ImageFormat, Luma};
use qrcode::QrCode;
use rand::{RngCore, rngs::OsRng};
use rusqlite::{Connection, TransactionBehavior, params};
use serde_json::{Value, json};
use sha1::Sha1;
use std::{
    collections::HashMap,
    io::Cursor,
    sync::{LazyLock, Mutex},
    time::{Duration, Instant},
};
use subtle::{ConditionallySelectable, ConstantTimeEq};

const ENROLLMENT_LIFETIME: Duration = Duration::from_secs(600);
const SETUP: &str = "mfaSetup";

struct Pending {
    account: i64,
    secret: String,
    codes: Vec<String>,
    expires: Instant,
}

static PENDING: LazyLock<Mutex<HashMap<String, Pending>>> =
    LazyLock::new(|| Mutex::new(HashMap::new()));

// RFC 6238 with SHA-1, six digits and a 30-second step, matching Speakeasy.
fn verify_totp(secret: &str, token: &str, seconds: i64) -> Option<i64> {
    if token.len() != 6 || !token.bytes().all(|b| b.is_ascii_digit()) || seconds < 0 {
        return None;
    }
    let Ok(key) = BASE32_NOPAD.decode(secret.trim_end_matches('=').to_ascii_uppercase().as_bytes())
    else {
        return None;
    };
    if key.is_empty() {
        return None;
    }
    let Ok(mac) = Hmac::<Sha1>::new_from_slice(&key) else {
        return None;
    };
    let step = seconds / 30;
    let mut matched = -1i64;
    for counter in (step - 2).max(0)..=step + 2 {
        let mut hmac = mac.clone();
        hmac.update(&counter.to_be_bytes());
        let digest = hmac.finalize().into_bytes();
        let offset = (digest[19] & 15) as usize;
        let truncated = u32::from_be_bytes([
            digest[offset] & 0x7f,
            digest[offset + 1],
            digest[offset + 2],
            digest[offset + 3],
        ]);
        let expected = format!("{:06}", truncated % 1_000_000);
        matched = i64::conditional_select(
            &matched,
            &counter,
            expected.as_bytes().ct_eq(token.as_bytes()),
        );
    }
    (matched >= 0).then_some(matched)
}

fn backup_codes() -> Vec<String> {
    let mut codes = Vec::with_capacity(10);
    while codes.len() < 10 {
        let mut code = random_hex(4).to_ascii_uppercase();
        code.insert(4, '-');
        if !codes.contains(&code) {
            codes.push(code);
        }
    }
    codes
}

async fn hash_codes(codes: Vec<String>) -> ApiResult<String> {
    password_job(move || {
        let hashes = codes
            .iter()
            .map(|s| hash(s))
            .collect::<ApiResult<Vec<_>>>()?;
        Ok(serde_json::to_string(&hashes)?)
    })
    .await
}

fn normalize_backup(token: &str) -> Option<String> {
    let token = token.trim();
    if !token.is_ascii() {
        return None;
    }
    let mut normalized = token.to_ascii_uppercase();
    if normalized.len() == 9 && normalized.as_bytes()[4] == b'-' {
        normalized.remove(4);
    }
    if normalized.len() != 8 || !normalized.bytes().all(|b| b.is_ascii_hexdigit()) {
        return None;
    }
    normalized.insert(4, '-');
    Some(normalized)
}

pub(super) enum Proof {
    Invalid,
    Totp(i64),
    Backup { before: String, after: String },
}

pub(super) async fn verify_login(user: &Credentials, token: &str) -> ApiResult<Proof> {
    if let Some(step) = user
        .secret
        .as_deref()
        .and_then(|secret| verify_totp(secret, token.trim(), Utc::now().timestamp()))
    {
        return Ok(Proof::Totp(step));
    }
    let (Some(code), Some(before)) = (normalize_backup(token), user.codes.clone()) else {
        return Ok(Proof::Invalid);
    };
    password_job(move || {
        let mut hashes: Vec<String> = serde_json::from_str(&before)?;
        let Some(index) = hashes
            .iter()
            .position(|hash| bcrypt::verify(&code, hash).unwrap_or(false))
        else {
            return Ok(Proof::Invalid);
        };
        hashes.remove(index);
        Ok(Proof::Backup {
            before,
            after: serde_json::to_string(&hashes)?,
        })
    })
    .await
}

pub(super) fn check_limit(db: &Connection, id: i64) -> ApiResult<()> {
    let count: i64 = db.query_row(
        "SELECT count(*) FROM mfa_attempts WHERE user_id=? AND success=0
         AND created_at > datetime('now', '-15 minutes')",
        [id],
        |r| r.get(0),
    )?;
    if count >= 5 {
        return Err(ApiError::new(
            StatusCode::TOO_MANY_REQUESTS,
            "Too many failed attempts. Please try again later.",
        ));
    }
    Ok(())
}

// Called within the login transaction, after verifying the credentials still
// match. Count failures atomically even for concurrent submissions.
pub(super) fn record_attempt(db: &Connection, id: i64, ip: &str, proof: Proof) -> ApiResult<bool> {
    check_limit(db, id)?;
    db.execute(
        "DELETE FROM mfa_attempts WHERE created_at <= datetime('now', '-1 day')",
        [],
    )?;
    let valid = match proof {
        Proof::Invalid => false,
        Proof::Totp(step) => {
            // Claim the successful counter once per account, even across restarts.
            // A concurrent duplicate is counted as a failure below.
            if db.execute(
                "INSERT INTO mfa_attempts(user_id,ip_address,success,totp_step) VALUES (?,?,1,?)
                 ON CONFLICT DO NOTHING",
                params![id, ip, step],
            )? == 1
            {
                return Ok(true);
            }
            false
        }
        Proof::Backup { before, after } => {
            db.execute(
                "UPDATE users SET backup_codes=?, updated_at=CURRENT_TIMESTAMP
                 WHERE id=? AND backup_codes=? AND is_active=1 AND mfa_enabled=1",
                params![after, id, before],
            )? == 1
        }
    };
    db.execute(
        "INSERT INTO mfa_attempts(user_id,ip_address,success) VALUES (?,?,?)",
        params![id, ip, valid],
    )?;
    Ok(valid)
}

fn qr_code(site: &str, email: &str, secret: &str) -> ApiResult<String> {
    let issuer = encoded(site);
    let uri = format!(
        "otpauth://totp/{issuer}:{}?secret={secret}&issuer={issuer}",
        encoded(email)
    );
    let code =
        QrCode::new(uri.as_bytes()).map_err(|_| ApiError::bad("Authenticator label too long"))?;
    let image = code.render::<Luma<u8>>().min_dimensions(256, 256).build();
    let mut png = Cursor::new(Vec::new());
    image
        .write_to(&mut png, ImageFormat::Png)
        .map_err(|_| ApiError::internal("Could not generate QR code"))?;
    Ok(format!(
        "data:image/png;base64,{}",
        STANDARD.encode(png.into_inner())
    ))
}

pub(super) async fn setup(
    State(app): State<App>,
    Extension(session): Extension<Session>,
) -> ApiResult<Json<Value>> {
    let user = session.auth()?;
    if Credentials::active(&app.db()?, user.id)?.mfa {
        return Err(ApiError::bad("MFA is already enabled"));
    }
    let mut bytes = [0u8; 32];
    OsRng.fill_bytes(&mut bytes);
    let secret = BASE32_NOPAD.encode(&bytes);
    let label = app.config()["branding"]["siteName"]
        .as_str()
        .filter(|s| !s.is_empty())
        .unwrap_or("Galleria")
        .to_owned();
    let email = user.email.clone();
    let key = secret.clone();
    let qr = tokio::task::spawn_blocking(move || qr_code(&label, &email, &key)).await??;
    let token = random_hex(32);
    let codes = backup_codes();
    let payload = json!({"setupToken":token,"secret":secret,"qrCode":qr,"backupCodes":codes});

    let previous = session.get(SETUP);
    {
        let mut pending = PENDING.lock().unwrap();
        if let Some(Value::String(old)) = previous {
            pending.remove(&old);
        }
        pending.insert(
            token.clone(),
            Pending {
                account: user.id,
                secret,
                codes,
                expires: Instant::now() + ENROLLMENT_LIFETIME,
            },
        );
    }
    session.put(SETUP, json!(token));
    tokio::spawn(async move {
        tokio::time::sleep(ENROLLMENT_LIFETIME).await;
        PENDING.lock().unwrap().remove(&token);
    });
    Ok(Json(payload))
}

fn expired() -> ApiError {
    ApiError::bad("Invalid or expired setup token")
}

pub(super) async fn verify_setup(
    State(app): State<App>,
    Extension(session): Extension<Session>,
    Json(input): Json<Value>,
) -> ApiResult<Json<Value>> {
    let user = session.auth()?;
    let (Some(setup), Some(token)) = (nonempty(&input["setupToken"]), nonempty(&input["token"]))
    else {
        return Err(ApiError::bad("Missing required fields"));
    };
    let current = Credentials::active(&app.db()?, user.id)?;
    if current.mfa || session.get(SETUP).as_ref().and_then(Value::as_str) != Some(setup) {
        return Err(expired());
    }
    let pending = {
        let mut entries = PENDING.lock().unwrap();
        let entry = entries.get(setup).ok_or_else(expired)?;
        if entry.account != user.id || entry.expires <= Instant::now() {
            return Err(expired());
        }
        if verify_totp(&entry.secret, token, Utc::now().timestamp()).is_none() {
            return Err(ApiError::bad("Invalid verification code"));
        }
        entries.remove(setup).ok_or_else(expired)?
    };

    // Ignore any client-supplied backup codes. Claim the pending setup on
    // the same, still valid session before applying the hashed credentials.
    let codes = hash_codes(pending.codes).await?;
    if session.take(SETUP).as_ref().and_then(Value::as_str) != Some(setup) {
        return Err(expired());
    }
    let mut db = app.db()?;
    let tx = db.transaction_with_behavior(TransactionBehavior::Immediate)?;
    current.ensure_current(&tx)?;
    tx.execute(
        "UPDATE users SET mfa_enabled=1, totp_secret=?, backup_codes=?, password_reset_token=NULL,
         password_reset_expires_at=NULL, updated_at=CURRENT_TIMESTAMP WHERE id=?",
        params![pending.secret, codes, user.id],
    )?;
    // Counter values from the user's previous authenticator no longer apply.
    tx.execute(
        "UPDATE mfa_attempts SET totp_step=NULL WHERE user_id=? AND totp_step IS NOT NULL",
        [user.id],
    )?;
    session.invalidate_others(&tx, user.id)?;
    tx.commit()?;
    notify_account(&app, "mfaEnabled", user);
    Ok(Json(json!({"success":true})))
}

pub(super) async fn disable(
    State(app): State<App>,
    Extension(session): Extension<Session>,
    input: Option<Json<Value>>,
) -> ApiResult<Json<Value>> {
    let user = session.auth()?;
    let current = Credentials::active(&app.db()?, user.id)?;
    reauth::require(
        &app,
        &session,
        &current,
        &input.unwrap_or(Json(Value::Null)).0,
    )
    .await?;
    let mut db = app.db()?;
    let tx = db.transaction_with_behavior(TransactionBehavior::Immediate)?;
    current.ensure_current(&tx)?;
    super::disable_mfa(&tx, user.id)?;
    session.invalidate_others(&tx, user.id)?;
    tx.commit()?;
    notify_account(&app, "mfaDisabled", user);
    Ok(Json(json!({"success":true})))
}

pub(super) async fn regenerate_codes(
    State(app): State<App>,
    Extension(session): Extension<Session>,
    input: Option<Json<Value>>,
) -> ApiResult<Json<Value>> {
    let user = session.auth()?;
    let current = Credentials::active(&app.db()?, user.id)?;
    if !current.mfa || current.secret.is_none() {
        return Err(ApiError::bad("MFA is not enabled"));
    }
    reauth::require(
        &app,
        &session,
        &current,
        &input.unwrap_or(Json(Value::Null)).0,
    )
    .await?;
    let codes = backup_codes();
    let hashes = hash_codes(codes.clone()).await?;
    let mut db = app.db()?;
    let tx = db.transaction_with_behavior(TransactionBehavior::Immediate)?;
    current.ensure_current(&tx)?;
    tx.execute(
        "UPDATE users SET backup_codes=?, password_reset_token=NULL,
         password_reset_expires_at=NULL, updated_at=CURRENT_TIMESTAMP WHERE id=?",
        params![hashes, user.id],
    )?;
    tx.commit()?;
    Ok(Json(json!({"backupCodes":codes})))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn totp_accepts_speakeasy_codes_and_rejects_malformed_or_expired_values() {
        let key = "JBSWY3DPEHPK3PXP";
        assert_eq!(
            verify_totp(key, "514657", 1_690_000_000),
            Some(1_690_000_000 / 30)
        );
        assert_eq!(verify_totp(key, "514657", 1_690_000_090), None);
        assert_eq!(verify_totp(key, "51465", 1_690_000_000), None);
        assert_eq!(verify_totp("", "514657", 1_690_000_000), None);
        assert_eq!(verify_totp("bad!", "514657", 1_690_000_000), None);
        // RFC 6238 SHA-1 vector, truncated to the six digits used in Galleria.
        assert_eq!(
            verify_totp("GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ", "287082", 59),
            Some(1)
        );
    }

    #[test]
    fn authenticators_can_only_use_a_counter_once_per_account() {
        let db = Connection::open_in_memory().unwrap();
        db.execute_batch(include_str!("../schema/tables.sql"))
            .unwrap();
        db.execute_batch(include_str!("../schema/indexes.sql"))
            .unwrap();
        db.execute("INSERT INTO users(email) VALUES ('one'),('two')", [])
            .unwrap();
        assert!(record_attempt(&db, 1, "127.0.0.1", Proof::Totp(5)).unwrap());
        assert!(!record_attempt(&db, 1, "127.0.0.2", Proof::Totp(5)).unwrap());
        assert!(record_attempt(&db, 2, "127.0.0.2", Proof::Totp(5)).unwrap());
        assert!(record_attempt(&db, 1, "127.0.0.1", Proof::Totp(6)).unwrap());
    }

    #[test]
    fn qr_and_recovery_codes_are_ready_for_existing_clients() {
        let qr = qr_code("Galleria & more", "alice@example.test", "JBSWY3DPEHPK3PXP").unwrap();
        assert!(qr.starts_with("data:image/png;base64,iVBOR"));
        let codes = backup_codes();
        assert_eq!(codes.len(), 10);
        for code in codes {
            assert_eq!(normalize_backup(&code.to_lowercase()), Some(code.clone()));
            assert_eq!(normalize_backup(&code.replace('-', "")), Some(code));
        }
        assert_eq!(normalize_backup("A--B"), None);
        assert_eq!(normalize_backup("0000-ÖXX"), None);
    }

    #[tokio::test]
    async fn entries_cannot_be_reused_or_bypass_the_attempt_limit() {
        let db = Connection::open_in_memory().unwrap();
        db.execute_batch(include_str!("../schema/tables.sql"))
            .unwrap();
        let digest = bcrypt::hash("AABB-CCDD", 4).unwrap();
        let data = json!([digest]).to_string();
        db.execute(
            "INSERT INTO users (email,backup_codes,mfa_enabled) VALUES ('test',?,1)",
            [data],
        )
        .unwrap();
        let old = Credentials::active(&db, 1).unwrap();
        let proof = verify_login(&old, "aabbccdd").await.unwrap();
        let stale = verify_login(&old, "aabb-ccdd").await.unwrap();
        assert!(record_attempt(&db, 1, "127.0.0.1", proof).unwrap());
        assert!(!record_attempt(&db, 1, "127.0.0.1", stale).unwrap());
        assert!(old.ensure_current(&db).is_err());
        for _ in 0..4 {
            assert!(!record_attempt(&db, 1, "127.0.0.1", Proof::Invalid).unwrap());
        }
        assert_eq!(
            check_limit(&db, 1).unwrap_err().status,
            StatusCode::TOO_MANY_REQUESTS
        );
        db.execute(
            "UPDATE mfa_attempts SET created_at=datetime('now', '-16 minutes')",
            [],
        )
        .unwrap();
        check_limit(&db, 1).unwrap();
    }
}
