use super::*;
use chrono::{Duration, SecondsFormat, Utc};
use sha2::{Digest, Sha256};

// A reset secret never needs to be recovered from the database. Keep accepting
// unexpired 64-character plaintext links issued by the pre-digest backend.
fn digest(token: &str) -> String {
    format!("sha256:{}", hex::encode(Sha256::digest(token.as_bytes())))
}

struct Account {
    id: i64,
    email: String,
    name: Option<String>,
    hash: Option<String>,
    mfa: bool,
    credentials: bool,
    active: bool,
}

fn lookup(db: &Connection, id: Option<i64>, email: Option<&str>) -> ApiResult<Option<Account>> {
    Ok(db
        .query_row(
            "SELECT id,email,name,password_hash,mfa_enabled,auth_methods,
                is_active=1 AND status='active' FROM users WHERE id=?1 OR email=?2",
            params![id, email],
            |r| {
                let methods = serde_json::from_str::<Vec<String>>(&r.get::<_, String>(5)?)
                    .unwrap_or_default();
                Ok(Account {
                    id: r.get(0)?,
                    email: r.get(1)?,
                    name: r.get(2)?,
                    hash: r.get(3)?,
                    mfa: r.get(4)?,
                    credentials: methods.iter().any(|m| m == "credentials"),
                    active: r.get(6)?,
                })
            },
        )
        .optional()?)
}

impl Account {
    fn eligible(&self, admin: bool) -> bool {
        self.active
            && self.hash.as_deref().is_some_and(|hash| !hash.is_empty())
            && valid_email(&self.email)
            && if admin { self.credentials } else { !self.mfa }
    }

    // SMTP delivery can take seconds. Commit only if the credentials, MFA state
    // and actual recipient still match the snapshot used to send the message.
    fn store_token(&self, db: &Connection, token: &str) -> ApiResult<()> {
        let expiry = (Utc::now() + Duration::hours(1)).to_rfc3339_opts(SecondsFormat::Millis, true);
        let changed = db.execute(
            "UPDATE users SET password_reset_token=?1, password_reset_expires_at=?2,
                updated_at=CURRENT_TIMESTAMP
             WHERE id=?3 AND email=?4 AND password_hash=?5 AND mfa_enabled=?6
                AND status='active' AND is_active=1",
            params![
                digest(token),
                expiry,
                self.id,
                self.email,
                self.hash,
                self.mfa
            ],
        )?;
        if changed != 1 {
            return Err(ApiError::conflict(
                "Account changed. Please request a new password reset.",
            ));
        }
        Ok(())
    }

    async fn deliver(&self, app: &App) -> ApiResult<String> {
        let token = crate::random_hex(32);
        if !email::send_password_reset(app, &self.email, &token, self.name.as_deref()).await {
            return Err(ApiError::internal(
                "Failed to send password reset email. Please check your SMTP configuration.",
            ));
        }
        Ok(token)
    }
}

async fn public_delivery(app: &App, email: String) -> ApiResult<()> {
    let Some(user) = lookup(&app.db()?, None, Some(&email))? else {
        return Ok(());
    };
    if !user.eligible(false) {
        return Ok(());
    }
    let token = user.deliver(app).await?;
    user.store_token(&app.db()?, &token)
}

pub(super) async fn request(State(app): State<App>, Json(input): Json<Value>) -> Reply {
    let email = email_field(&input)?.to_owned();
    // Public response timing and content must not disclose if an account exists,
    // has MFA enabled, uses Google, or if mail delivery failed.
    if email::enabled(&app) {
        tokio::spawn(async move {
            if public_delivery(&app, email).await.is_err() {
                tracing::warn!("Could not deliver password reset");
            }
        });
    }
    Ok(Json(
        json!({"success":true,"message":"If the email exists, a password reset link has been sent"}),
    ))
}

pub(super) async fn admin_request(
    State(app): State<App>,
    Extension(session): Extension<Session>,
    Path(raw): Path<String>,
) -> Reply {
    let actor = session.admin()?;
    let user = lookup(&app.db()?, Some(user_id(&raw)?), None)?
        .ok_or_else(|| ApiError::not_found("User not found"))?;
    if !user.eligible(true) {
        return Err(ApiError::bad("User does not use password authentication"));
    }
    let token = user.deliver(&app).await?;
    admin_write(&mut app.db()?, actor.id, |db| user.store_token(db, &token))?;
    announce(
        &app,
        "adminPasswordReset",
        json!({"adminName":actor_name(actor),"targetUserEmail":user.email}),
    );
    Ok(Json(
        json!({"success":true,"emailSent":true,"message":"Password reset email has been sent"}),
    ))
}

struct Recipient {
    id: i64,
    email: String,
    name: String,
}

fn recipient(db: &Connection, token: &str) -> ApiResult<Recipient> {
    let invalid = || ApiError::not_found("Invalid password reset link");
    if !valid_token(token) {
        return Err(invalid());
    }
    let (user, valid) = db.query_row(
        "SELECT id,email,COALESCE(NULLIF(name,''),email),julianday(password_reset_expires_at)>julianday('now')
         FROM users WHERE password_reset_token IN (?1,?2) AND is_active=1 AND status='active'
           AND password_hash IS NOT NULL AND password_hash<>'' AND julianday(password_reset_expires_at) IS NOT NULL",
        params![digest(token),token], |r| Ok((Recipient {
            id:r.get(0)?,email:r.get(1)?,name:r.get(2)?
        }, r.get::<_,bool>(3)?))
    ).optional()?.ok_or_else(invalid)?;
    if !valid_email(&user.email) {
        return Err(invalid());
    }
    if !valid {
        return Err(ApiError::bad("Password reset link has expired"));
    }
    Ok(user)
}

pub(super) async fn validate(State(app): State<App>, Path(token): Path<String>) -> Reply {
    let user = recipient(&app.db()?, &token)?;
    Ok(Json(json!({"valid":true,"email":user.email})))
}

fn consume(db: &mut Connection, user: &Recipient, token: &str, hash: &str) -> ApiResult<()> {
    let tx = db.transaction_with_behavior(TransactionBehavior::Immediate)?;
    if !valid_token(token) || tx.execute(
        "UPDATE users SET password_hash=?1, password_reset_token=NULL,
             password_reset_expires_at=NULL, updated_at=CURRENT_TIMESTAMP
         WHERE id=?2 AND email=?3 AND password_reset_token IN (?4,?5)
             AND julianday(password_reset_expires_at)>julianday('now')
             AND is_active=1 AND status='active' AND password_hash IS NOT NULL AND password_hash<>''",
        params![hash,user.id,user.email,digest(token),token]
    )? != 1 {
        return Err(ApiError::bad("Invalid or expired password reset link"));
    }
    // Roll back the password update if revoking other sessions fails.
    session::invalidate(&tx, user.id)?;
    tx.commit()?;
    Ok(())
}

pub(super) async fn complete(
    State(app): State<App>,
    Extension(session): Extension<Session>,
    Path(token): Path<String>,
    Json(input): Json<Value>,
) -> Reply {
    let password = input["password"]
        .as_str()
        .filter(|s| !s.is_empty())
        .ok_or_else(|| ApiError::bad("Password is required"))?;
    auth::validate_password(password)?;
    let user = recipient(&app.db()?, &token)?;
    let hash = auth::hash_password(password).await?;
    consume(&mut app.db()?, &user, &token, &hash)?;
    if session.user.as_ref().is_some_and(|u| u.id == user.id) {
        session.logout();
    }
    announce(
        &app,
        "passwordChanged",
        json!({"userName":user.name,"userEmail":user.email}),
    );
    Ok(Json(json!({"success":true})))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::accounts::tests::database;

    #[test]
    fn reset_uses_legacy_or_hashed_tokens_once_and_revokes_sessions() {
        for legacy in [true, false] {
            let mut db = database();
            let token = crate::random_hex(32);
            if legacy {
                db.execute("UPDATE users SET password_reset_token=?1,password_reset_expires_at=datetime('now','+1 hour') WHERE id=1",
                    [&token]).unwrap();
            } else {
                let account = lookup(&db, None, Some("admin@example.test"))
                    .unwrap()
                    .unwrap();
                account.store_token(&db, &token).unwrap();
                let stored: String = db
                    .query_row(
                        "SELECT password_reset_token FROM users WHERE id=1",
                        [],
                        |r| r.get(0),
                    )
                    .unwrap();
                assert_eq!(stored, digest(&token));
                assert!(recipient(&db, &stored).is_err());
                assert!(recipient(&db, stored.strip_prefix("sha256:").unwrap()).is_err());
            }
            db.execute_batch(r#"INSERT INTO sessions(sid,sess,expire) VALUES
                ('a','{"userId":1}','2099-01-01'),('b','{"userId":1}','2099-01-01'),('c','{"userId":2}','2099-01-01');"#).unwrap();
            let user = recipient(&db, &token).unwrap();
            consume(&mut db, &user, &token, "new").unwrap();
            assert!(recipient(&db, &token).is_err());
            assert!(consume(&mut db, &user, &token, "replay").is_err());
            let survivors: String = db
                .query_row("SELECT group_concat(sid) FROM sessions", [], |r| r.get(0))
                .unwrap();
            assert_eq!(survivors, "c");
            assert!(db.query_row("SELECT password_hash='new' AND password_reset_token IS NULL AND password_reset_expires_at IS NULL
                FROM users WHERE id=1",[],|r|r.get::<_,bool>(0)).unwrap());
        }
    }

    #[test]
    fn public_resets_exclude_mfa_and_recheck_credentials_after_smtp() {
        let db = database();
        let account = lookup(&db, Some(1), None).unwrap().unwrap();
        assert!(account.eligible(false));
        db.execute("UPDATE users SET mfa_enabled=1 WHERE id=1", [])
            .unwrap();
        assert!(account.store_token(&db, &crate::random_hex(32)).is_err());
        let protected = lookup(&db, Some(1), None).unwrap().unwrap();
        assert!(!protected.eligible(false));
        assert!(protected.eligible(true));
        db.execute("UPDATE users SET password_hash='changed' WHERE id=1", [])
            .unwrap();
        assert!(protected.store_token(&db, &crate::random_hex(32)).is_err());
        db.execute("UPDATE users SET is_active=0 WHERE id=1", [])
            .unwrap();
        assert!(!lookup(&db, Some(1), None).unwrap().unwrap().eligible(true));
    }

    #[test]
    fn expiration_is_rechecked_after_hashing_and_failed_revocation_rolls_back() {
        let mut db = database();
        let token = crate::random_hex(32);
        let account = lookup(&db, Some(1), None).unwrap().unwrap();
        account.store_token(&db, &token).unwrap();
        let user = recipient(&db, &token).unwrap();
        db.execute(
            "UPDATE users SET password_reset_expires_at='2001-01-01' WHERE id=1",
            [],
        )
        .unwrap();
        assert!(consume(&mut db, &user, &token, "late").is_err());
        account.store_token(&db, &token).unwrap();
        db.execute("DROP TABLE sessions", []).unwrap();
        assert!(consume(&mut db, &user, &token, "lost").is_err());
        assert!(recipient(&db, &token).is_ok());
        assert_eq!(
            lookup(&db, Some(1), None).unwrap().unwrap().hash,
            account.hash
        );
    }
}
