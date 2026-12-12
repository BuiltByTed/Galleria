use super::*;
use axum::{
    body::{Body, to_bytes},
    http::Request,
    middleware,
};
use tower::ServiceExt;

// A real Node bcrypt fixture from the pre-Rust backend.
const NODE_DIGEST: &str = "$2b$04$/Sjd2VniysgAPiUyrC/hbOEi0tqGOAkdoIEWloyoJEdbtspG6gxrW";
const PASSWORD: &str = "session-test-hash";

#[test]
fn validate_before_hashing() {
    assert!(validate_password("short").is_err());
    assert!(validate_password(&"é".repeat(36)).is_ok());
    assert!(validate_password(&"é".repeat(37)).is_err());
    assert!(validate_password("  spaces  ").is_ok());
}

#[tokio::test]
async fn legacy_bcrypt_verification_does_not_trim_passwords() {
    assert!(verify_password(PASSWORD, Some(NODE_DIGEST)).await.unwrap());
    assert!(
        !verify_password("session-test-hash ", Some(NODE_DIGEST))
            .await
            .unwrap()
    );
    assert!(!verify_password(PASSWORD, Some("malformed")).await.unwrap());
}

async fn request(
    app: &Router,
    path: &str,
    cookie: &str,
    body: Option<Value>,
) -> (StatusCode, String, Value) {
    let req = Request::builder()
        .method(if body.is_some() { "POST" } else { "GET" })
        .uri(format!("/api/auth-extended/{path}"))
        .header("Cookie", cookie)
        .header("Content-Type", "application/json")
        .body(Body::from(body.map(|v| v.to_string()).unwrap_or_default()))
        .unwrap();
    let response = app.clone().oneshot(req).await.unwrap();
    let status = response.status();
    let cookie = response
        .headers()
        .get("set-cookie")
        .and_then(|v| v.to_str().ok())
        .unwrap_or("")
        .split(';')
        .next()
        .unwrap()
        .to_owned();
    let data = to_bytes(response.into_body(), 1_048_576).await.unwrap();
    (status, cookie, serde_json::from_slice(&data).unwrap())
}

#[tokio::test]
async fn local_sign_in_and_mfa_with_a_real_sqlite_session() {
    let dir = tempfile::tempdir().unwrap();
    let root = std::path::PathBuf::from(env!("CARGO_MANIFEST_DIR"))
        .parent()
        .unwrap()
        .to_owned();
    let app = App::new(root, dir.path().to_owned()).unwrap();
    let db = app.db().unwrap();
    let code = bcrypt::hash("AABB-CCDD", 4).unwrap();
    db.execute(
        "INSERT INTO users(email,auth_methods,password_hash,mfa_enabled,backup_codes)
         VALUES ('photographer','[\"credentials\"]',?,1,?)",
        params![NODE_DIGEST, json!([code]).to_string()],
    )
    .unwrap();
    let router = routes()
        .layer(middleware::from_fn_with_state(
            app.clone(),
            crate::session::middleware,
        ))
        .layer(Extension(RequestInfo {
            ip: "127.0.0.1".to_owned(),
            origin: "http://localhost".to_owned(),
            secure: false,
        }))
        .with_state(app);
    let mut body = json!({"username":"photographer","password":PASSWORD});
    let (status, cookie, reply) = request(&router, "login", "", Some(body.clone())).await;
    assert_eq!(status, StatusCode::UNAUTHORIZED);
    assert_eq!(reply["requiresMFA"], true);
    assert!(cookie.is_empty());

    body["mfaToken"] = json!("aabbccdd");
    let (status, cookie, reply) = request(&router, "login", "", Some(body)).await;
    assert_eq!(status, StatusCode::OK, "{reply}");
    assert!(cookie.starts_with("connect.sid="));
    assert_eq!(reply["user"]["email"], "photographer");
    assert!(reply["user"].get("password_hash").is_none());
    let (status, _, methods) = request(&router, "user/methods", &cookie, None).await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(methods["mfaEnabled"], true);
    assert_eq!(methods["hasPassword"], true);
    assert_eq!(methods["authMethods"], json!(["credentials"]));

    let (status, _, reply) = request(&router, "mfa/disable", &cookie, Some(json!({}))).await;
    assert_eq!(status, StatusCode::UNAUTHORIZED);
    assert_eq!(reply["code"], "password_required");

    let (status, _, _) = request(
        &router,
        "mfa/disable",
        &cookie,
        Some(json!({"password":PASSWORD})),
    )
    .await;
    assert_eq!(status, StatusCode::OK);

    // A setup may be retried after a typo, but only by the session that
    // requested it. The server-side cookie store contains no raw credentials.
    let (status, _, pending) = request(&router, "mfa/setup", &cookie, Some(json!({}))).await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(pending["backupCodes"].as_array().unwrap().len(), 10);
    let raw: String = db
        .query_row("SELECT sess FROM sessions", [], |row| row.get(0))
        .unwrap();
    assert!(!raw.contains(pending["secret"].as_str().unwrap()));
    assert!(!raw.contains(pending["backupCodes"][0].as_str().unwrap()));

    let input = json!({"setupToken":pending["setupToken"],"token":"not-a-code"});
    let (_, _, result) = request(&router, "mfa/verify-setup", &cookie, Some(input.clone())).await;
    assert_eq!(result["error"], "Invalid verification code");
    let (_, other, _) = request(
        &router,
        "login",
        "",
        Some(json!({"email":"photographer","password":PASSWORD})),
    )
    .await;
    let (_, _, result) = request(&router, "mfa/verify-setup", &other, Some(input)).await;
    assert_eq!(result["error"], "Invalid or expired setup token");

    db.execute("UPDATE users SET is_active=0", []).unwrap();
    let (status, _, _) = request(&router, "user/methods", &cookie, None).await;
    assert_eq!(status, StatusCode::UNAUTHORIZED);
}
