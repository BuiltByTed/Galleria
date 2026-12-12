use super::*;
use tempfile::TempDir;

fn fixture() -> (TempDir, App) {
    let dir = tempfile::tempdir().unwrap();
    let root = std::path::PathBuf::from(env!("CARGO_MANIFEST_DIR"))
        .parent()
        .unwrap()
        .to_owned();
    let app = App::new(root, dir.path().to_path_buf()).unwrap();
    app.db().unwrap().execute_batch(
        r#"INSERT INTO users(id,email,role,auth_methods,password_hash,passkeys,google_id)
               VALUES (1,'first@example.test','admin','["credentials","passkey"]','private-password',
                       '[{"id":"private-passkey"}]','google-first');
           INSERT INTO users(id,email,role) VALUES (2,'second@example.test','viewer');"#
    ).unwrap();
    (dir, app)
}

fn save(session: &Session) -> String {
    let set = session.save(true).unwrap().unwrap();
    let mut headers = HeaderMap::new();
    headers.insert(header::COOKIE, set);
    request_token(&headers).unwrap()
}

#[test]
fn anonymous_requests_remain_stateless_and_tokens_are_host_only() {
    let (_dir, app) = fixture();
    assert!(!Session::anonymous(app).needs_save());
    let token = random_hex(32);
    let secure = cookie(&token, true);
    let line = secure.to_str().unwrap();
    assert!(line.starts_with("connect.sid="));
    assert!(line.contains("Max-Age=86400"));
    for flag in ["Path=/", "HttpOnly", "SameSite=Lax", "Secure"] {
        assert!(line.contains(flag));
    }
    assert!(!line.contains("Domain="));
    assert!(!cookie(&token, false).to_str().unwrap().contains("Secure"));
    let mut headers = HeaderMap::new();
    headers.append(
        header::COOKIE,
        "connect.sid=s%3Alegacy.signed".parse().unwrap(),
    );
    assert_eq!(request_token(&headers), None);
    headers.append(
        header::COOKIE,
        format!("other=1; connect.sid={token}").parse().unwrap(),
    );
    assert_eq!(request_token(&headers), Some(token));
}

#[tokio::test]
async fn middleware_only_issues_successful_logins_and_preserves_public_caching() {
    use axum::{
        Extension, Router, body::Body, http::StatusCode, middleware::from_fn_with_state,
        routing::get,
    };
    use tower::ServiceExt;

    let (_dir, app) = fixture();
    let router = Router::new()
        .route(
            "/failed",
            get(|Extension(session): Extension<Session>| async move {
                session.login(1);
                StatusCode::INTERNAL_SERVER_ERROR
            }),
        )
        .route(
            "/ok",
            get(|Extension(session): Extension<Session>| async move {
                session.login(1);
                StatusCode::OK
            }),
        )
        .route(
            "/photos/avatar.png",
            get(|Extension(session): Extension<Session>| async move {
                assert!(session.user.is_none());
                [(header::CACHE_CONTROL, "public, immutable")]
            }),
        )
        .layer(from_fn_with_state(app.clone(), middleware));
    let request = |uri| Request::builder().uri(uri).body(Body::empty()).unwrap();
    let failed = router.clone().oneshot(request("/failed")).await.unwrap();
    assert_eq!(failed.status(), StatusCode::INTERNAL_SERVER_ERROR);
    assert!(!failed.headers().contains_key(header::SET_COOKIE));
    let login = router.clone().oneshot(request("/ok")).await.unwrap();
    assert_eq!(login.headers()[header::CACHE_CONTROL], "private, no-store");
    let mut avatar = request("/photos/avatar.png?v=1");
    avatar
        .headers_mut()
        .insert(header::COOKIE, login.headers()[header::SET_COOKIE].clone());
    let token = request_token(avatar.headers()).unwrap();
    assert!(Session::load(app, token, false).unwrap().active_admin());
    let public = router.oneshot(avatar).await.unwrap();
    assert_eq!(public.headers()[header::CACHE_CONTROL], "public, immutable");
    assert!(!public.headers().contains_key(header::SET_COOKIE));
}

#[test]
fn login_rotates_the_cookie_and_reloads_active_roles() {
    let (_dir, app) = fixture();
    let session = Session::anonymous(app.clone());
    session.put("pending", json!("old challenge"));
    let old = save(&session);
    let pending = Session::load(app.clone(), old.clone(), true).unwrap();
    assert!(pending.auth().is_err());
    pending.login(1);
    let token = save(&pending);
    assert_ne!(old, token);
    assert!(
        Session::load(app.clone(), old, true)
            .unwrap()
            .existing
            .is_none()
    );
    let logged = Session::load(app.clone(), token.clone(), true).unwrap();
    assert!(logged.get("pending").is_none());
    assert!(logged.get("authenticatedAt").unwrap().is_i64());
    assert!(logged.admin().is_ok() && logged.manager().is_ok());
    let profile = &logged.auth().unwrap().profile;
    assert_eq!(profile["passkey_count"], 1);
    assert_eq!(profile["passkey_enabled"], true);
    assert_eq!(profile["mfa_enabled"], false);
    assert_eq!(profile["auth_methods"], json!(["credentials", "passkey"]));
    assert!(!profile.to_string().contains("private-"));
    assert!(
        Session::load(app.clone(), token.clone(), false)
            .unwrap()
            .auth()
            .is_err()
    );
    let db = app.db().unwrap();
    db.execute("UPDATE users SET role='manager' WHERE id=1", [])
        .unwrap();
    assert!(!logged.active_admin());
    assert!(logged.active_manager());
    db.execute("UPDATE users SET role='viewer' WHERE id=1", [])
        .unwrap();
    assert!(!logged.active_manager());
    let viewer = Session::load(app.clone(), token.clone(), true).unwrap();
    assert!(viewer.auth().is_ok() && viewer.manager().is_err());
    db.execute("UPDATE users SET is_active=0 WHERE id=1", [])
        .unwrap();
    assert!(
        Session::load(app.clone(), token.clone(), true)
            .unwrap()
            .auth()
            .is_err()
    );
    db.execute("UPDATE users SET is_active=1 WHERE id=1", [])
        .unwrap();
    assert!(Session::load(app, token, true).unwrap().auth().is_err());
}

#[test]
fn challenge_claims_are_single_use_even_between_concurrent_snapshots() {
    let (_dir, app) = fixture();
    let session = Session::anonymous(app.clone());
    session.put("challenge", json!({"state":"once"}));
    let token = save(&session);
    let first = Session::load(app.clone(), token.clone(), true).unwrap();
    let second = Session::load(app.clone(), token.clone(), true).unwrap();
    assert_eq!(first.take("challenge"), Some(json!({"state":"once"})));
    assert_eq!(second.take("challenge"), None);
    first.put("first", json!(true));
    second.put("second", json!(true));
    save(&first);
    save(&second);
    let after = Session::load(app, token, true).unwrap();
    assert_eq!(after.get("first"), Some(json!(true)));
    assert_eq!(after.get("second"), Some(json!(true)));
    assert!(after.get("challenge").is_none());
}

#[test]
fn logout_and_account_invalidation_cannot_be_undone_by_older_requests() {
    let (_dir, app) = fixture();
    let issue = |id| {
        let session = Session::anonymous(app.clone());
        session.login(id);
        save(&session)
    };
    let one = issue(1);
    let another = issue(1);
    let other_user = issue(2);
    let pending = Session::load(app.clone(), one.clone(), true).unwrap();
    pending.put("changed", json!(true));
    let mut db = app.db().unwrap();
    let tx = db.transaction().unwrap();
    invalidate(&tx, 1).unwrap();
    tx.rollback().unwrap();
    assert!(pending.active_admin());
    invalidate(&db, 1).unwrap();
    assert!(pending.save(true).unwrap().is_none());
    for token in [one, another] {
        assert!(
            Session::load(app.clone(), token, true)
                .unwrap()
                .auth()
                .is_err()
        );
    }
    let active = Session::load(app.clone(), other_user.clone(), true).unwrap();
    assert!(active.auth().is_ok());
    active.logout();
    assert!(active.auth().is_err());
    let clear = active.save(true).unwrap().unwrap();
    assert!(clear.to_str().unwrap().contains("Max-Age=0"));
    assert!(
        Session::load(app, other_user, true)
            .unwrap()
            .auth()
            .is_err()
    );
}

#[test]
fn self_service_mfa_changes_revoke_siblings_in_the_same_transaction() {
    let (_dir, app) = fixture();
    let issue = |id| {
        let session = Session::anonymous(app.clone());
        session.login(id);
        Session::load(app.clone(), save(&session), true).unwrap()
    };
    let current = issue(1);
    let sibling = issue(1);
    let mut db = app.db().unwrap();
    assert!(current.invalidate_others(&db, 2).is_err());
    let tx = db.transaction().unwrap();
    current.invalidate_others(&tx, 1).unwrap();
    tx.rollback().unwrap();
    assert!(sibling.active_admin());
    let tx = db.transaction().unwrap();
    current.invalidate_others(&tx, 1).unwrap();
    tx.commit().unwrap();
    assert!(current.active_admin());
    assert!(!sibling.active_admin());
    assert!(sibling.invalidate_others(&db, 1).is_err());
}

#[test]
fn secrets_and_expiry_are_enforced_server_side() {
    let (_dir, app) = fixture();
    let session = Session::anonymous(app.clone());
    session.login(1);
    let token = save(&session);
    let old_key = storage_key(&app.config(), &token, true).unwrap();
    assert_ne!(old_key, token);
    let new_config = json!({"environment":{"auth":{"sessionSecret":random_hex(32)}}});
    assert_ne!(old_key, storage_key(&new_config, &token, true).unwrap());
    let db = app.db().unwrap();
    db.execute(
        "UPDATE sessions SET expire=?1",
        [timestamp(Utc::now() + Duration::hours(1))],
    )
    .unwrap();
    assert!(
        Session::load(app.clone(), token.clone(), true)
            .unwrap()
            .needs_save()
    );
    db.execute(
        "UPDATE sessions SET expire=?1",
        [timestamp(Utc::now() - Duration::seconds(1))],
    )
    .unwrap();
    assert!(Session::load(app, token, true).unwrap().auth().is_err());
}

#[test]
fn newly_issued_sessions_are_bound_to_the_verified_credential() {
    let (_dir, app) = fixture();
    let session = Session::anonymous(app.clone());
    session.login(1);
    session.put(
        "credentialStamp",
        json!(hex::encode(Sha256::digest(b"private-password"))),
    );
    let token = save(&session);
    let db = app.db().unwrap();
    db.execute(
        "UPDATE users SET password_hash='replacement' WHERE id=1",
        [],
    )
    .unwrap();
    assert!(session.save(true).is_err());
    assert!(Session::load(app, token, true).unwrap().auth().is_err());
}

#[test]
fn pending_password_login_cannot_bypass_new_mfa() {
    let (_dir, app) = fixture();
    let pending = Session::anonymous(app.clone());
    pending.login(1);
    pending.put("issueMfa", json!(false));
    app.db()
        .unwrap()
        .execute("UPDATE users SET mfa_enabled=1 WHERE id=1", [])
        .unwrap();
    assert!(pending.save(true).is_err());
    pending.put("issueMfa", json!(true));
    let token = save(&pending);
    let active = Session::load(app, token, true).unwrap();
    assert!(active.admin().is_ok());
    assert!(active.get("issueMfa").is_none());
}

#[test]
fn google_session_requires_same_subject_and_current_allowlist() {
    let (_dir, app) = fixture();
    let db = app.db().unwrap();
    let mut record = Record {
        user_id: Some(1),
        ..Record::default()
    };
    record.values.insert(
        "googleIdentity".into(),
        json!({
            "id":"google-first", "email":"first@example.test"
        }),
    );
    let mut config = json!({"environment":{"auth":{
        "google":{"enabled":true,"clientId":"sample-client","clientSecret":"sample-secret"},
        "authorizedEmails":["first@example.test"]
    }}});
    assert!(account(&db, &record, &config).unwrap().is_some());
    config["environment"]["auth"]["authorizedEmails"] = json!([]);
    assert!(account(&db, &record, &config).unwrap().is_none());
    config["environment"]["auth"]["authorizedEmails"] = json!(["first@example.test"]);
    db.execute("UPDATE users SET google_id='changed' WHERE id=1", [])
        .unwrap();
    assert!(account(&db, &record, &config).unwrap().is_none());
}

#[test]
fn removing_a_passkey_revokes_only_sessions_that_used_it() {
    let (_dir, app) = fixture();
    let credential = Session::anonymous(app.clone());
    credential.login(1);
    let keep = save(&credential);
    let passkey = Session::anonymous(app.clone());
    passkey.login(1);
    passkey.put("passkeyId", json!("private-passkey"));
    let revoke = save(&passkey);
    app.db()
        .unwrap()
        .execute("UPDATE users SET passkeys='[]' WHERE id=1", [])
        .unwrap();
    assert!(
        Session::load(app.clone(), revoke, true)
            .unwrap()
            .auth()
            .is_err()
    );
    assert!(Session::load(app, keep, true).unwrap().auth().is_ok());
}
