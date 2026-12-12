use super::*;

pub(super) fn database() -> Connection {
    let db = Connection::open_in_memory().unwrap();
    db.execute_batch(include_str!("../schema/tables.sql"))
        .unwrap();
    db.execute_batch(
        r#"INSERT INTO users (id, email, name, role, password_hash, auth_methods)
        VALUES (1,'admin@example.test','Admin','admin','first-hash','["credentials"]'),
            (2,'other@example.test',NULL,'viewer','second-hash','["credentials"]');"#,
    )
    .unwrap();
    db
}

#[test]
fn ids_and_addresses_are_unambiguous() {
    for invalid in [
        "",
        "0",
        "-1",
        "+7",
        "1admin",
        "1.5",
        "01",
        " 1",
        "9007199254740992",
    ] {
        assert!(user_id(invalid).is_err());
    }
    assert_eq!(user_id("7").unwrap(), 7);
    for invalid in [
        "abc",
        "name@host",
        "name@a..test",
        "one@host.test,two@host.test",
        "name@host.test\n",
    ] {
        assert!(!valid_email(invalid));
    }
    assert!(valid_email("one+two@host.test"));
}

#[test]
fn directory_hides_credentials_and_computes_expiration() {
    let db = database();
    db.execute_batch(
        r#"UPDATE users SET passkeys='[{"credentialID":"sensitive"}]',totp_secret='do-not-show',
              password_reset_token='sensitive' WHERE id=1;
           UPDATE users SET is_active=0 WHERE id=2;
           INSERT INTO users (email,status,invite_token,invite_expires_at)
               VALUES ('pending@example.test','invited','private-invitation','2000-01-01');"#,
    )
    .unwrap();
    let rows = user_directory(&db).unwrap();
    assert_eq!(rows.len(), 2);
    let admin = rows.iter().find(|row| row["id"] == 1).unwrap();
    assert_eq!(admin["passkey_count"], 1);
    assert!(admin["status"].is_null());
    assert_eq!(admin["auth_methods"], json!(["credentials"]));
    assert!(rows.iter().any(|v| v["status"] == "invite_expired"));
    for user in rows {
        for key in [
            "passkeys",
            "invite_token",
            "totp_secret",
            "password_reset_token",
            "password_hash",
            "backup_codes",
        ] {
            assert!(user.get(key).is_none());
        }
    }
}

#[test]
fn stale_admin_cannot_commit_after_losing_privileges() {
    let mut db = database();
    db.execute("UPDATE users SET role='viewer' WHERE id=1", [])
        .unwrap();
    let result = admin_write(&mut db, 1, |_| -> ApiResult<()> { panic!("unreachable") });
    assert_eq!(
        result.unwrap_err().status,
        axum::http::StatusCode::FORBIDDEN
    );
}

#[test]
fn account_routes_are_compatible() {
    let _ = routes().merge(auth::routes());
}

async fn call(
    app: &App,
    role: Option<&str>,
    method: &str,
    path: &str,
    payload: Value,
    expected: u16,
) -> Value {
    use axum::{
        body::{Body, to_bytes},
        http::Request,
    };
    use tower::ServiceExt;

    let mut session = Session::anonymous(app.clone());
    session.user = role.map(|role| User {
        id: 1,
        name: None,
        email: "owner@example.test".to_owned(),
        role: role.to_owned(),
        profile: Value::Null,
    });
    let response = routes()
        .layer(Extension(session))
        .with_state(app.clone())
        .oneshot(
            Request::builder()
                .uri(format!("/api/auth-extended/{path}"))
                .method(method)
                .header("content-type", "application/json")
                .body(Body::from(payload.to_string()))
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(response.status().as_u16(), expected, "{method} {path}");
    assert_eq!(response.headers()[CACHE_CONTROL], "private, no-store");
    let body = to_bytes(response.into_body(), 65536).await.unwrap();
    serde_json::from_slice(&body).unwrap()
}

fn app_fixture() -> (tempfile::TempDir, App) {
    let data = tempfile::tempdir().unwrap();
    let root = std::path::Path::new(env!("CARGO_MANIFEST_DIR"))
        .parent()
        .unwrap()
        .to_owned();
    let app = App::new(root, data.path().to_owned()).unwrap();
    (data, app)
}

#[tokio::test]
async fn admin_authorization_and_manual_invitation_flow() {
    let (_data, app) = app_fixture();
    let db = app.db().unwrap();
    db.execute(
        "INSERT INTO users(id,email,role) VALUES (1,'owner@example.test','admin')",
        [],
    )
    .unwrap();

    let admin = Some("admin");
    call(&app, None, "GET", "users", Value::Null, 401).await;
    call(&app, Some("manager"), "GET", "users", Value::Null, 403).await;
    call(&app, admin, "POST", "users/1/reset-mfa", Value::Null, 403).await;
    call(&app, admin, "DELETE", "users/1", Value::Null, 400).await;
    call(
        &app,
        admin,
        "PATCH",
        "users/1/role",
        json!({"role":"viewer"}),
        400,
    )
    .await;

    let invite = json!({"email":"invitee@example.test","role":"manager"});
    call(&app, Some("viewer"), "POST", "invite", invite.clone(), 403).await;
    let invitation = call(&app, admin, "POST", "invite", invite, 200).await;
    assert_eq!(invitation["emailSent"], false);
    assert_eq!(invitation["emailEnabled"], false);
    let token = invitation["user"]["invite_token"].as_str().unwrap();
    let path = format!("invite/{token}");
    assert!(invitation["inviteUrl"].as_str().unwrap().ends_with(&path));
    let link = call(&app, admin, "GET", "users/2/invite-link", Value::Null, 200).await;
    assert_eq!(link["inviteUrl"], invitation["inviteUrl"]);
    let details = call(&app, None, "GET", &path, Value::Null, 200).await;
    assert_eq!(
        details,
        json!({"valid":true,"email":"invitee@example.test","role":"manager"})
    );
    let directory = call(&app, admin, "GET", "users", Value::Null, 200).await;
    assert!(!directory.to_string().contains(token));

    call(&app, admin, "POST", "invite/resend/2", Value::Null, 200).await;
    call(&app, None, "GET", &path, Value::Null, 404).await;
    call(
        &app,
        admin,
        "PATCH",
        "users/2/role",
        json!({"role":"viewer"}),
        200,
    )
    .await;
    assert_eq!(target(&db, 2).unwrap().2, "viewer");
    call(&app, admin, "DELETE", "users/2", Value::Null, 200).await;
    assert!(target(&db, 2).is_err());
}

#[tokio::test]
async fn public_recovery_keeps_account_state_private_and_honors_legacy_links() {
    let (_data, app) = app_fixture();
    let db = app.db().unwrap();
    let token = crate::random_hex(32);
    db.execute(
        r#"INSERT INTO users(email, auth_methods, password_hash, password_reset_token, password_reset_expires_at)
           VALUES ('member@example.test', '["credentials"]', 'prior', ?, datetime('now','+1 hour'))"#,
        [&token]
    ).unwrap();

    let mut replies = Vec::new();
    for email in ["member@example.test", "unknown@example.test"] {
        let response = call(
            &app,
            None,
            "POST",
            "password-reset/request",
            json!({"email":email}),
            200,
        )
        .await;
        assert_eq!(response["success"], true);
        replies.push(response);
    }
    assert_eq!(replies[0], replies[1]);
    let path = format!("password-reset/{token}");
    let known = call(&app, None, "GET", &path, Value::Null, 200).await;
    assert_eq!(known, json!({"valid":true, "email":"member@example.test"}));
    let endpoint = format!("{path}/complete");
    call(
        &app,
        None,
        "POST",
        &endpoint,
        json!({"password":"too-soon".repeat(10)}),
        400,
    )
    .await;
    call(
        &app,
        None,
        "POST",
        &endpoint,
        json!({"password":"replacement"}),
        200,
    )
    .await;
    call(&app, None, "GET", &path, Value::Null, 404).await;
    call(
        &app,
        None,
        "POST",
        &endpoint,
        json!({"password":"replay-attempt"}),
        404,
    )
    .await;
    let hash: String = db
        .query_row(
            "SELECT password_hash FROM users WHERE password_reset_token IS NULL",
            [],
            |r| r.get(0),
        )
        .unwrap();
    assert!(bcrypt::verify("replacement", hash.as_str()).unwrap());
}

#[tokio::test]
async fn admin_mfa_reset_revokes_only_the_target_sessions_and_clears_recovery_material() {
    let (_data, app) = app_fixture();
    let db = app.db().unwrap();
    db.execute_batch(
        r#"INSERT INTO users (id,email,role,mfa_enabled,totp_secret,backup_codes,password_reset_token)
           VALUES (1,'owner@example.test','admin',0,NULL,NULL,NULL),
                  (2,'member@example.test','viewer',1,'secret','["code"]','obsolete-link');
           INSERT INTO sessions (sid,sess,expire) VALUES
                  ('owner','{"userId":1}','2099-01-01'), ('member','{"userId":2}','2099-01-01');"#
    ).unwrap();
    call(
        &app,
        Some("admin"),
        "POST",
        "users/2/reset-mfa",
        Value::Null,
        200,
    )
    .await;
    let cleared: bool = db
        .query_row(
            "SELECT mfa_enabled=0 AND totp_secret IS NULL AND backup_codes IS NULL
          AND password_reset_token IS NULL FROM users WHERE id=2",
            [],
            |r| r.get(0),
        )
        .unwrap();
    assert!(cleared);
    let sessions: String = db
        .query_row("SELECT group_concat(sid) FROM sessions", [], |r| r.get(0))
        .unwrap();
    assert_eq!(sessions, "owner");
}
