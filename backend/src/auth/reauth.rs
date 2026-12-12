//! Step-up authorization for disabling MFA and replacing recovery codes.
use super::{Credentials, json_array, nonempty, verify_password};
use crate::{ApiError, ApiResult, App, Session};
use axum::http::StatusCode;
use chrono::Utc;
use serde_json::{Value, json};

const RECENT_MS: i64 = 5 * 60 * 1000;

fn recent(authenticated_at: Option<i64>, now: i64) -> bool {
    authenticated_at
        .and_then(|then| now.checked_sub(then))
        .is_some_and(|age| (0..=RECENT_MS).contains(&age))
}

#[derive(Debug, PartialEq)]
enum Proof<'a> {
    Password(&'a str),
    Passkey(&'a Value, &'a str),
    RecentLogin,
}

fn plan<'a>(
    password: bool,
    passkeys: bool,
    recent_login: bool,
    input: &'a Value,
) -> ApiResult<Proof<'a>> {
    let mut methods = Vec::new();
    if password {
        if let Some(password) = nonempty(&input["password"]) {
            return Ok(Proof::Password(password));
        }
        methods.push("password");
    }
    if passkeys {
        let credential = input
            .get("passkeyCredential")
            .filter(|value| !value.is_null())
            .unwrap_or(&input["credential"]);
        let sid = nonempty(&input["passkeySessionId"]).or_else(|| nonempty(&input["sessionId"]));
        if !credential.is_null()
            && let Some(sid) = sid
        {
            return Ok(Proof::Passkey(credential, sid));
        }
        methods.push("passkey");
    }
    if !password {
        if recent_login {
            return Ok(Proof::RecentLogin);
        }
        methods.push("recent_login");
    }

    let (code, message) = if password {
        ("password_required", "Password required")
    } else if passkeys {
        ("passkey_reauth_required", "Re-authentication required")
    } else {
        (
            "reauth_required",
            "Re-authentication required. Sign in again to continue.",
        )
    };
    Err(ApiError::json(
        StatusCode::UNAUTHORIZED,
        json!({"error":message, "code":code, "availableMethods":methods}),
    ))
}

pub(super) async fn require(
    app: &App,
    session: &Session,
    credentials: &Credentials,
    input: &Value,
) -> ApiResult<()> {
    let row = crate::row(
        &app.db()?,
        "SELECT passkeys FROM users WHERE id=?",
        [credentials.id],
    )?
    .ok_or_else(|| ApiError::unauthorized("Not authenticated"))?;
    let has_passkeys = !json_array(&row["passkeys"])?.is_empty();
    let has_password = credentials
        .password
        .as_deref()
        .is_some_and(|s| !s.is_empty());
    let timestamp = session.get("authenticatedAt").and_then(|v| v.as_i64());
    match plan(
        has_password,
        has_passkeys,
        recent(timestamp, Utc::now().timestamp_millis()),
        input,
    )? {
        Proof::Password(password) => {
            if !verify_password(password, credentials.password.as_deref()).await? {
                return Err(ApiError::json(
                    StatusCode::UNAUTHORIZED,
                    json!({"error":"Invalid password", "code":"invalid_password"}),
                ));
            }
        }
        Proof::Passkey(credential, sid) => {
            crate::passkeys::verify_reauth(app, session, credential, sid).await?;
            session.put("authenticatedAt", json!(Utc::now().timestamp_millis()));
        }
        Proof::RecentLogin => {}
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn recent_login_requires_a_valid_timestamp() {
        let now = 1_000_000;
        for at in [
            None,
            Some(i64::MIN),
            Some(now + 1),
            Some(now - RECENT_MS - 1),
        ] {
            assert!(!recent(at, now));
        }
        assert!(recent(Some(now), now));
        assert!(recent(Some(now - RECENT_MS), now));
    }

    #[test]
    fn password_accounts_require_new_proof_even_with_a_recent_login() {
        let input = json!({"password":""});
        let error = plan(true, true, true, &input).unwrap_err();
        assert_eq!(error.body["code"], "password_required");
        assert_eq!(
            error.body["availableMethods"],
            json!(["password", "passkey"])
        );
        let input = json!({"password":"my-password"});
        assert!(matches!(
            plan(true, false, false, &input),
            Ok(Proof::Password("my-password"))
        ));
        let input = json!({"passkeySessionId":"sid","passkeyCredential":{"id":"id"}});
        assert!(matches!(
            plan(true, true, false, &input),
            Ok(Proof::Passkey(_, "sid"))
        ));
    }

    #[test]
    fn passwordless_accounts_need_recent_login_or_a_registered_assertion() {
        let input = json!({"sessionId":"sid", "credential":{"id":"id"}});
        assert!(matches!(
            plan(false, true, false, &input),
            Ok(Proof::Passkey(_, "sid"))
        ));
        assert!(matches!(
            plan(false, false, true, &input),
            Ok(Proof::RecentLogin)
        ));
        assert_eq!(
            plan(false, false, false, &input).unwrap_err().body["code"],
            "reauth_required"
        );
        let empty = json!({});
        assert_eq!(
            plan(false, true, false, &empty).unwrap_err().body["code"],
            "passkey_reauth_required"
        );
        assert!(matches!(
            plan(false, true, true, &empty),
            Ok(Proof::RecentLogin)
        ));
    }
}
