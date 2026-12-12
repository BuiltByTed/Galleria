//! Account administration, invitations and password recovery for existing SQLite installations.
use crate::{ApiError, ApiResult, App, Session, User, auth, email, notify, session};
use axum::{
    Extension, Json, Router,
    extract::{Path, State},
    http::{HeaderValue, header::CACHE_CONTROL},
    middleware::map_response,
    response::Response,
    routing::{delete, get, patch, post},
};
use rusqlite::{Connection, OptionalExtension, TransactionBehavior, params};
use serde_json::{Value, json};

mod invitations;
mod resets;
#[cfg(test)]
mod tests;

type Reply = ApiResult<Json<Value>>;

pub fn routes() -> Router<App> {
    Router::new()
        .route("/api/auth-extended/invite", post(invitations::create))
        .route(
            "/api/auth-extended/invite/resend/{user_id}",
            post(invitations::resend),
        )
        .route(
            "/api/auth-extended/invite/{token}",
            get(invitations::validate),
        )
        .route(
            "/api/auth-extended/invite/{token}/complete",
            post(invitations::complete),
        )
        .route(
            "/api/auth-extended/password-reset/request",
            post(resets::request),
        )
        .route(
            "/api/auth-extended/password-reset/{token}",
            get(resets::validate),
        )
        .route(
            "/api/auth-extended/password-reset/{token}/complete",
            post(resets::complete),
        )
        .route("/api/auth-extended/users", get(list))
        .route(
            "/api/auth-extended/users/{user_id}/invite-link",
            get(invitations::link),
        )
        .route(
            "/api/auth-extended/users/{user_id}/reset-mfa",
            post(reset_mfa),
        )
        .route(
            "/api/auth-extended/users/{user_id}/send-password-reset",
            post(resets::admin_request),
        )
        .route("/api/auth-extended/users/{user_id}", delete(remove))
        .route(
            "/api/auth-extended/users/{user_id}/role",
            patch(change_role),
        )
        .layer(map_response(|mut res: Response| async move {
            res.headers_mut()
                .insert(CACHE_CONTROL, HeaderValue::from_static("private, no-store"));
            res
        }))
}

// Use the same positive, canonical ID range as the JavaScript client.
fn user_id(raw: &str) -> ApiResult<i64> {
    raw.parse::<i64>()
        .ok()
        .filter(|id| (1..=9_007_199_254_740_991).contains(id) && id.to_string() == raw)
        .ok_or_else(|| ApiError::bad("Invalid user id"))
}

fn valid_role(role: &str) -> bool {
    matches!(role, "viewer" | "manager" | "admin")
}

fn valid_email(address: &str) -> bool {
    email::valid_recipient(address)
        && address.split_once('@').is_some_and(|(_, domain)| {
            !domain.contains("..")
                && domain
                    .rsplit_once('.')
                    .is_some_and(|(host, suffix)| !host.is_empty() && !suffix.is_empty())
        })
}

fn email_field(input: &Value) -> ApiResult<&str> {
    input["email"]
        .as_str()
        .filter(|v| valid_email(v))
        .ok_or_else(|| ApiError::bad("A valid email is required"))
}

fn valid_token(token: &str) -> bool {
    token.len() == 64
        && token
            .bytes()
            .all(|b| b.is_ascii_hexdigit() && !b.is_ascii_uppercase())
}

fn actor_name(actor: &User) -> &str {
    actor
        .name
        .as_deref()
        .filter(|s| !s.is_empty())
        .unwrap_or(&actor.email)
}

// Recheck permissions inside the same transaction as each admin write. Two
// overlapping requests must not demote or delete both remaining administrators.
fn admin_write<T>(
    db: &mut Connection,
    actor: i64,
    action: impl FnOnce(&Connection) -> ApiResult<T>,
) -> ApiResult<T> {
    let tx = db.transaction_with_behavior(TransactionBehavior::Immediate)?;
    let allowed = tx.query_row(
        "SELECT EXISTS(SELECT 1 FROM users WHERE id=?1 AND role='admin'
            AND status='active' AND is_active=1)",
        [actor],
        |row| row.get::<_, bool>(0),
    )?;
    if !allowed {
        return Err(ApiError::forbidden("Administrator access required"));
    }
    let result = action(&tx)?;
    tx.commit()?;
    Ok(result)
}

// Notifications are best-effort. No secrets or email addresses go into logs.
fn announce(app: &App, event: &'static str, details: Value) {
    let app = app.clone();
    tokio::spawn(async move {
        if notify::send(&app, event, details).await.is_err() {
            tracing::warn!(event, "Account notification failed");
        }
    });
}

fn user_directory(db: &Connection) -> ApiResult<Vec<Value>> {
    // Never return the raw row. Invite links are retrieved one at a time.
    let mut stmt = db.prepare(
        "SELECT id, email, name, role, auth_methods, mfa_enabled,
            CASE WHEN json_valid(passkeys) THEN json_array_length(passkeys) ELSE 0 END AS passkey_count,
            is_active,
            CASE WHEN status='invited' AND julianday(invite_expires_at)>julianday('now') THEN 'invited'
                 WHEN status IN ('invited','invite_expired') THEN 'invite_expired' END AS invite_status,
            created_at, last_login_at
        FROM users WHERE is_active=1 ORDER BY created_at DESC, id DESC"
    )?;
    let users = stmt
        .query_map([], |row| {
            let methods =
                serde_json::from_str::<Vec<String>>(&row.get::<_, String>("auth_methods")?)
                    .unwrap_or_default();
            Ok(json!({
                "id": row.get::<_,i64>("id")?,
                "email": row.get::<_,String>("email")?,
                "name": row.get::<_,Option<String>>("name")?,
                "role": row.get::<_,String>("role")?,
                "auth_methods": methods,
                "mfa_enabled": row.get::<_,bool>("mfa_enabled")?,
                "passkey_count": row.get::<_,i64>("passkey_count")?,
                "is_active": row.get::<_,bool>("is_active")?,
                "status": row.get::<_,Option<String>>("invite_status")?,
                "created_at": row.get::<_,String>("created_at")?,
                "last_login_at": row.get::<_,Option<String>>("last_login_at")?,
            }))
        })?
        .collect::<rusqlite::Result<_>>()?;
    Ok(users)
}

async fn list(State(app): State<App>, Extension(session): Extension<Session>) -> Reply {
    session.admin()?;
    Ok(Json(json!({ "users": user_directory(&app.db()?)? })))
}

fn target(db: &Connection, id: i64) -> ApiResult<(String, String, String, bool)> {
    db.query_row(
        "SELECT email, COALESCE(NULLIF(name,''), email), role, mfa_enabled FROM users WHERE id=?1",
        [id],
        |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?)),
    )
    .optional()?
    .ok_or_else(|| ApiError::not_found("User not found"))
}

async fn reset_mfa(
    State(app): State<App>,
    Extension(session): Extension<Session>,
    Path(raw): Path<String>,
) -> Reply {
    let actor = session.admin()?;
    let id = user_id(&raw)?;
    if id == actor.id {
        return Err(ApiError::forbidden(
            "Use MFA settings to disable your own MFA",
        ));
    }
    let (email, name) = admin_write(&mut app.db()?, actor.id, |db| {
        let (email, name, _, enabled) = target(db, id)?;
        if !enabled {
            return Err(ApiError::bad("User does not have MFA enabled"));
        }
        auth::disable_mfa(db, id)?;
        session::invalidate(db, id)?;
        Ok((email, name))
    })?;
    announce(
        &app,
        "mfaDisabled",
        json!({"userName":name,"userEmail":email}),
    );
    Ok(Json(
        json!({"success":true,"message":"MFA has been disabled"}),
    ))
}

async fn remove(
    State(app): State<App>,
    Extension(session): Extension<Session>,
    Path(raw): Path<String>,
) -> Reply {
    let actor = session.admin()?;
    let id = user_id(&raw)?;
    if id == actor.id {
        return Err(ApiError::bad("Cannot delete your own account"));
    }
    let email = admin_write(&mut app.db()?, actor.id, |db| {
        let (email, _, _, _) = target(db, id)?;
        session::invalidate(db, id)?;
        db.execute("DELETE FROM users WHERE id=?1", [id])?;
        Ok(email)
    })?;
    announce(
        &app,
        "userDeleted",
        json!({"userEmail":email,"deletedBy":actor_name(actor)}),
    );
    Ok(Json(
        json!({"success":true,"message":"User deleted successfully"}),
    ))
}

async fn change_role(
    State(app): State<App>,
    Extension(session): Extension<Session>,
    Path(raw): Path<String>,
    Json(input): Json<Value>,
) -> Reply {
    let actor = session.admin()?;
    let id = user_id(&raw)?;
    let role = input["role"]
        .as_str()
        .filter(|s| valid_role(s))
        .ok_or_else(|| ApiError::bad("Invalid role. Must be admin, manager, or viewer"))?;
    if id == actor.id {
        return Err(ApiError::bad("Cannot change your own role"));
    }
    let (email, name, old_role, _) = admin_write(&mut app.db()?, actor.id, |db| {
        let user = target(db, id)?;
        db.execute(
            "UPDATE users SET role=?1, updated_at=CURRENT_TIMESTAMP WHERE id=?2",
            params![role, id],
        )?;
        Ok(user)
    })?;
    announce(
        &app,
        "userRoleChanged",
        json!({
            "userName":name, "userEmail":email, "oldRole":old_role, "newRole":role
        }),
    );
    Ok(Json(
        json!({"success":true,"role":role,"message":"User role updated successfully"}),
    ))
}
