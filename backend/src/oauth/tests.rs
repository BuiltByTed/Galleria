use super::*;
use axum::{
    Form,
    body::{Body, to_bytes},
    http::Request,
};
use std::collections::HashMap;
use tower::ServiceExt;

const EMAIL: &str = "photographer@example.com";
const SUBJECT: &str = "1234567890123";

fn google() -> Google {
    Google {
        client_id: "client".into(),
        secret: "test-client-secret".into(),
        redirect_uri: "https://photos.example.com/api/auth/google/callback".into(),
    }
}

fn config() -> Value {
    let google = google();
    json!({"environment":{"auth":{
        "google": {"enabled":true,"clientId":google.client_id,"clientSecret":google.secret},
        "authorizedEmails": [" Photographer@example.com ", "second@example.com"]
    }}})
}

fn profile() -> GoogleProfile {
    GoogleProfile {
        sub: SUBJECT.to_owned(),
        email: Some(EMAIL.into()),
        email_verified: Some(true),
        picture: Some("https://example.com/photo.jpg".into()),
        name: Some("Photographer".into()),
    }
}

fn database() -> Connection {
    let db = Connection::open_in_memory().unwrap();
    db.execute_batch(include_str!("../schema/tables.sql"))
        .unwrap();
    db
}

#[test]
fn authorization_binds_pkce_state_to_this_client_origin_and_time() {
    let mut client = google();
    let (url, pending) = client.authorization().unwrap();
    assert_eq!(
        url.origin().ascii_serialization(),
        "https://accounts.google.com"
    );
    assert!(!url.as_str().contains(&client.secret));
    assert!(!pending.to_string().contains(&client.secret));
    let query: HashMap<_, _> = url.query_pairs().collect();
    assert_eq!(query["client_id"], client.client_id);
    assert_eq!(query["redirect_uri"], client.redirect_uri);
    assert_eq!(query["scope"], "openid profile email");
    assert_eq!(query["code_challenge_method"], "S256");
    let issued = pending["issued"].as_i64().unwrap();
    let state = &query["state"];
    let verifier = client.verifier(&pending, state, issued).unwrap();
    assert!(!url.as_str().contains(verifier));
    assert_eq!(
        query["code_challenge"],
        URL_SAFE_NO_PAD.encode(Sha256::digest(verifier.as_bytes()))
    );
    assert!(client.verifier(&pending, &random_hex(32), issued).is_none());
    assert!(client.verifier(&pending, state, issued - 1).is_none());
    assert!(client.verifier(&pending, state, issued + MAX_AGE).is_none());
    client.redirect_uri.push('/');
    assert!(client.verifier(&pending, state, issued).is_none());
    client.redirect_uri.pop();
    client.client_id.push('2');
    assert!(client.verifier(&pending, state, issued).is_none());
}

#[test]
fn login_discovery_excludes_inactive_accounts_and_invalid_passkeys() {
    let db = database();
    db.execute_batch(
        r#"
        INSERT INTO users (email,passkeys,password_hash,is_active,status) VALUES
            ('pending','[{}]','hash',1,'invited'),
            ('disabled','[{}]','hash',0,'active'),
            ('active','invalid',' ',1,'active');
    "#,
    )
    .unwrap();
    assert_eq!(methods(&db).unwrap(), (false, false));
    db.execute("UPDATE users SET passkeys='[{}]' WHERE email='active'", [])
        .unwrap();
    assert_eq!(methods(&db).unwrap(), (true, false));
    db.execute(
        "UPDATE users SET passkeys='[]',password_hash='hash' WHERE email='active'",
        [],
    )
    .unwrap();
    assert_eq!(methods(&db).unwrap(), (false, true));
}

#[test]
fn linking_preserves_the_local_account_and_refuses_reassigned_addresses() {
    let mut db = database();
    db.execute_batch(
        r#"INSERT INTO users(email,auth_methods,password_hash,role)
                          VALUES ('Photographer@example.com','["credentials"]','hash','admin')"#,
    )
    .unwrap();
    let cfg = config();
    let mut person = profile();
    let account = link_account(&mut db, &cfg, &person).unwrap();
    assert_eq!(account, (1, "Photographer@example.com".into()));
    assert_eq!(link_account(&mut db, &cfg, &person).unwrap(), account);
    let row = crate::row(&db, "SELECT * FROM users WHERE id=1", [])
        .unwrap()
        .unwrap();
    assert_eq!(row["auth_methods"], r#"["credentials","google"]"#);
    assert_eq!(row["role"], "admin");
    assert_eq!(row["password_hash"], "hash");
    assert_eq!(row["google_id"], SUBJECT);
    assert!(row["last_login_at"].is_string());
    person.email = Some("second@example.com".into());
    assert_eq!(link_account(&mut db, &cfg, &person), Err("unauthorized"));
    person.email = Some(EMAIL.into());
    person.sub = "other".into();
    assert_eq!(link_account(&mut db, &cfg, &person), Err("unauthorized"));
}

#[test]
fn only_verified_allow_listed_google_users_can_join_and_only_as_viewers() {
    let mut db = database();
    let mut person = profile();
    let cfg = config();
    person.email = None;
    assert_eq!(link_account(&mut db, &cfg, &person), Err("no_email"));
    person.email = Some("unknown@example.com".into());
    assert_eq!(link_account(&mut db, &cfg, &person), Err("unauthorized"));
    person.email = Some(EMAIL.into());
    person.email_verified = Some(false);
    assert_eq!(link_account(&mut db, &cfg, &person), Err("unauthorized"));
    person.email_verified = Some(true);
    let account = link_account(&mut db, &cfg, &person).unwrap();
    assert_eq!(account, (1, EMAIL.to_owned()));
    let role: String = db
        .query_row("SELECT role FROM users WHERE id=1", [], |row| row.get(0))
        .unwrap();
    assert_eq!(role, "viewer");
    db.execute("UPDATE users SET is_active=0", []).unwrap();
    assert_eq!(link_account(&mut db, &cfg, &person), Err("unauthorized"));
    db.execute("UPDATE users SET is_active=1,status='invited'", [])
        .unwrap();
    assert_eq!(link_account(&mut db, &cfg, &person), Err("unauthorized"));
}

#[test]
fn session_ends_when_the_binding_or_authorization_is_revoked() {
    let mut cfg = config();
    let identity = json!({"id":SUBJECT,"email":EMAIL});
    assert!(session_allowed(&cfg, &identity, EMAIL, Some(SUBJECT)));
    assert!(!session_allowed(
        &cfg,
        &identity,
        "second@example.com",
        Some(SUBJECT)
    ));
    assert!(!session_allowed(&cfg, &identity, EMAIL, Some("another")));
    assert!(!session_allowed(&cfg, &identity, EMAIL, None));
    cfg["environment"]["auth"]["authorizedEmails"] = json!([]);
    assert!(!session_allowed(&cfg, &identity, EMAIL, Some(SUBJECT)));
    let mut cfg = config();
    cfg["environment"]["auth"]["google"]["enabled"] = json!(false);
    assert!(!session_allowed(&cfg, &identity, EMAIL, Some(SUBJECT)));
}

#[tokio::test]
async fn code_exchange_uses_server_side_form_and_bearer_header() {
    async fn token(Form(fields): Form<HashMap<String, String>>) -> Json<Value> {
        assert_eq!(fields["grant_type"], "authorization_code");
        assert_eq!(fields["code"], "example/code+1");
        assert_eq!(fields["client_secret"], google().secret);
        assert_eq!(fields["redirect_uri"], google().redirect_uri);
        assert_eq!(fields["code_verifier"], "test-verifier");
        Json(json!({"access_token":"mock-access-token"}))
    }
    async fn userinfo(headers: HeaderMap) -> Json<Value> {
        assert_eq!(headers[header::AUTHORIZATION], "Bearer mock-access-token");
        Json(json!({"sub":SUBJECT,"email":EMAIL,"email_verified":true}))
    }

    let mock = Router::new()
        .route("/token", post(token))
        .route("/userinfo", get(userinfo));
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let origin = format!("http://{}", listener.local_addr().unwrap());
    let server = tokio::spawn(async move { axum::serve(listener, mock).await.unwrap() });
    let client = reqwest::Client::builder().no_proxy().build().unwrap();
    let person = fetch_profile(
        &client,
        &google(),
        "example/code+1",
        "test-verifier",
        (&format!("{origin}/token"), &format!("{origin}/userinfo")),
    )
    .await
    .unwrap();
    assert_eq!(person.email.as_deref(), Some(EMAIL));
    assert_eq!(person.sub, SUBJECT);
    assert_eq!(person.email_verified, Some(true));
    server.abort();
}

fn fixture() -> (tempfile::TempDir, App, Router) {
    let dir = tempfile::tempdir().unwrap();
    let root = std::path::Path::new(env!("CARGO_MANIFEST_DIR"))
        .parent()
        .unwrap()
        .to_path_buf();
    let app = App::new(root, dir.path().to_path_buf()).unwrap();
    let router = routes()
        .layer(axum::middleware::from_fn_with_state(
            app.clone(),
            crate::session::middleware,
        ))
        .with_state(app.clone());
    (dir, app, router)
}

fn request(path: &str) -> Request<Body> {
    Request::get(path).body(Body::empty()).unwrap()
}

#[tokio::test]
async fn status_and_logout_use_private_responses_and_reject_cross_site_logout() {
    let (_dir, app, router) = fixture();
    app.db()
        .unwrap()
        .execute(
            "INSERT INTO users(email,role,password_hash) VALUES ('test','admin','private-value')",
            [],
        )
        .unwrap();
    let status = router
        .clone()
        .oneshot(request("/api/auth/status"))
        .await
        .unwrap();
    assert_eq!(status.status(), StatusCode::OK);
    assert_eq!(status.headers()[header::CACHE_CONTROL], "private, no-store");
    let bytes = to_bytes(status.into_body(), 4096).await.unwrap();
    let data: Value = serde_json::from_slice(&bytes).unwrap();
    assert_eq!(
        data,
        json!({
            "authenticated":false,
            "availableAuthMethods":{"google":false,"passkey":false,"password":true},
            "googleOAuthEnabled":false
        })
    );
    let disabled = router
        .clone()
        .oneshot(request("/api/auth/google"))
        .await
        .unwrap();
    assert_eq!(disabled.status(), StatusCode::NOT_FOUND);
    let mut cross_site = request("/api/auth/logout-redirect");
    cross_site
        .headers_mut()
        .insert("sec-fetch-site", HeaderValue::from_static("cross-site"));
    let denied = router.clone().oneshot(cross_site).await.unwrap();
    assert_eq!(denied.status(), StatusCode::FORBIDDEN);
    assert!(!denied.headers().contains_key(header::SET_COOKIE));
    let redirect = router
        .clone()
        .oneshot(request("/api/auth/logout-redirect"))
        .await
        .unwrap();
    assert_eq!(redirect.status(), StatusCode::FOUND);
    assert_eq!(redirect.headers()[header::LOCATION], "/");
    let logout = router
        .oneshot(
            Request::post("/api/auth/logout")
                .body(Body::empty())
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(logout.status(), StatusCode::OK);
    assert!(
        logout.headers()[header::SET_COOKIE]
            .to_str()
            .unwrap()
            .contains("Max-Age=0")
    );
    assert_eq!(
        to_bytes(logout.into_body(), 4096).await.unwrap(),
        r#"{"success":true}"#
    );
}

#[tokio::test]
async fn callback_requires_session_state_and_sanitizes_provider_errors() {
    let (_dir, app, router) = fixture();
    let mut cfg = app.raw_config();
    cfg["environment"]["auth"]["google"] = config()["environment"]["auth"]["google"].clone();
    cfg["environment"]["auth"]["sessionSecret"] = json!(random_hex(32));
    cfg["environment"]["frontend"]["siteUrl"] = json!("https://photos.example.com");
    app.save_config(&cfg).unwrap();
    let sign_in = router
        .clone()
        .oneshot(request("/api/auth/google"))
        .await
        .unwrap();
    assert_eq!(sign_in.status(), StatusCode::FOUND);
    assert_eq!(sign_in.headers()[header::REFERRER_POLICY], "no-referrer");
    let redirect = Url::parse(sign_in.headers()[header::LOCATION].to_str().unwrap()).unwrap();
    let query: HashMap<_, _> = redirect.query_pairs().collect();
    let origin = if app.api_url().is_empty() {
        app.site_url()
    } else {
        app.api_url()
    };
    assert_eq!(
        query["redirect_uri"],
        format!("{origin}/api/auth/google/callback")
    );
    let session = sign_in.headers()[header::SET_COOKIE]
        .to_str()
        .unwrap()
        .split(';')
        .next()
        .unwrap();
    let failure = format!("{}/auth/error?reason=failed", app.site_url());
    let orphan = router
        .clone()
        .oneshot(request(&format!(
            "/api/auth/google/callback?state={}&code=missing-session",
            query["state"]
        )))
        .await
        .unwrap();
    assert_eq!(orphan.headers()[header::LOCATION], failure);
    let mut denied = request(&format!(
        "/api/auth/google/callback?state={}&error=access_denied&error_description=private",
        query["state"]
    ));
    denied
        .headers_mut()
        .insert(header::COOKIE, HeaderValue::from_str(session).unwrap());
    let result = router.oneshot(denied).await.unwrap();
    assert_eq!(result.status(), StatusCode::FOUND);
    assert_eq!(result.headers()[header::LOCATION], failure);
    let saved: String = app
        .db()
        .unwrap()
        .query_row("SELECT sess FROM sessions", [], |r| r.get(0))
        .unwrap();
    assert!(!saved.contains(PENDING));
}
