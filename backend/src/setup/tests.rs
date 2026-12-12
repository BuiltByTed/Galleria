use super::*;
use axum::{
    body::{Body, to_bytes},
    http::{Request, StatusCode},
};
use image::{DynamicImage, ImageFormat};
use std::io::Cursor;
use tempfile::TempDir;
use tower::ServiceExt;

fn fixture() -> (TempDir, App) {
    let directory = tempfile::tempdir().unwrap();
    let data = directory.path().join("data");
    fs::create_dir(&data).unwrap();
    fs::write(data.join("GeoLite2-City.mmdb"), b"test").unwrap();
    fs::write(
        data.join(".installation-analytics.json"),
        br#"{"installation_started":true,"setup_complete":true}"#,
    )
    .unwrap();
    let root = std::path::Path::new(env!("CARGO_MANIFEST_DIR"))
        .parent()
        .unwrap();
    let app = App::new(root.to_owned(), data).unwrap();
    (directory, app)
}

fn test_router(app: &App) -> Router {
    routes()
        .layer(Extension(crate::Session::anonymous(app.clone())))
        .layer(Extension(RequestInfo {
            ip: "127.0.0.1".into(),
            origin: "http://127.0.0.1:38912".into(),
            secure: false,
        }))
        .with_state(app.clone())
}

async fn request(router: &Router, method: &str, path: &str, body: Value) -> (StatusCode, Value) {
    let response = router
        .clone()
        .oneshot(
            Request::builder()
                .method(method)
                .uri(path)
                .header("content-type", "application/json")
                .body(Body::from(body.to_string()))
                .unwrap(),
        )
        .await
        .unwrap();
    let status = response.status();
    let bytes = to_bytes(response.into_body(), 1024 * 1024).await.unwrap();
    (status, serde_json::from_slice(&bytes).unwrap())
}

#[test]
fn public_branding_only_includes_valid_supported_fields() {
    let mut patch = json!({
        "headerBlur": true,
        "customCSS": "body { color: red; }",
        "avatarCacheBust": 123, "gridColumns0": 1, "headerOpacity": 0,
        "enableAnimatedBackground": false,
    });
    assert_eq!(public_branding(&patch)["headerBlur"], 10);
    validate_branding(&mut patch).unwrap();
    assert_eq!(patch["headerBlur"], 10);
    patch["sessionSecret"] = json!("private");
    patch["avatarPath"] = json!("//other.example.com/");
    let public = public_branding(&patch);
    assert!(public.get("sessionSecret").is_none());
    assert_eq!(public["siteName"], "Galleria");
    assert_eq!(public["avatarPath"], "/photos/avatar.png");
    for field in [
        "headerBlur",
        "customCSS",
        "avatarCacheBust",
        "gridColumns0",
        "headerOpacity",
        "enableAnimatedBackground",
    ] {
        assert_eq!(public[field], patch[field]);
    }
    for mut invalid in [
        json!({"customCSS":"</STYLE>"}),
        json!({"headerOpacity":1.01}),
        json!({"gridColumns0":0}),
        json!({"avatarPath":"/\\wrong"}),
        json!({"unexpected":true}),
    ] {
        assert!(validate_branding(&mut invalid).is_err());
    }
}

#[test]
fn external_navigation_rejects_ambiguous_urls_and_only_publishes_title_and_url() {
    let links = json!([
        {"title":" Local ", "url":"/album?view=grid","secret":"private"},
        {"title":"Blog","url":"https://example.com/"}
    ]);
    let public = validate_links(&links).unwrap();
    assert_eq!(public[0], json!({"title":"Local","url":"/album?view=grid"}));
    let invalid = json!([
        {"title":"x","url":"//example.org"},
        {"title":"x","url":"/\\example.org"},
        {"title":"x","url":"data:,abc"},
        {"title":"x","url":"https://user:secret@example.com/"},
        {"title":"x","url":1}, null
    ]);
    assert!(validate_links(&invalid).is_err());
    assert_eq!(public_links(&invalid), json!([]));
    assert!(validate_links(&Value::Array(vec![links[0].clone(); 51])).is_err());
}

#[tokio::test]
async fn existing_accounts_lock_setup_even_without_config() {
    let (_dir, app) = fixture();
    let db = app.db().unwrap();
    assert!(!setup_locked(&app, &db).unwrap());
    db.execute("INSERT INTO users(email,is_active) VALUES ('owner',0)", [])
        .unwrap();
    assert!(setup_locked(&app, &db).unwrap());
    let api = test_router(&app);
    let (status, _) = request(&api, "POST", "/api/setup/initialize", json!({})).await;
    assert_eq!(status, StatusCode::CONFLICT);
    let (status, _) = request(&api, "POST", "/api/setup/upload-avatar", json!({})).await;
    assert_eq!(status, StatusCode::CONFLICT);
    assert!(!app.configured());
}

#[tokio::test]
async fn failed_config_save_rolls_back_the_first_account_for_retry() {
    let (_dir, app) = fixture();
    let mut config = app.raw_config();
    let input = json!({
        "authorizedEmail": "owner@example.org",
        "authMethod": "google",
        "googleClientId": "test",
        "googleClientSecret": "test-secret"
    });
    let admin = prepare_admin(&input, &mut config).await.unwrap();
    assert!(claim(&app, &admin, &json!({})).is_err());
    assert!(!setup_locked(&app, &app.db().unwrap()).unwrap());
    claim(&app, &admin, &config).unwrap();
    assert!(app.configured());
    assert_eq!(
        claim(&app, &admin, &config).unwrap_err().status,
        StatusCode::CONFLICT
    );
    let count: i64 = app
        .db()
        .unwrap()
        .query_row("SELECT count(*) FROM users", [], |r| r.get(0))
        .unwrap();
    assert_eq!(count, 1);
}

#[tokio::test]
async fn failed_commit_leaves_no_active_config_and_setup_can_retry() {
    let (_dir, app) = fixture();
    let db = app.db().unwrap();
    // The deferred constraint lets INSERT succeed, then rejects COMMIT.
    db.execute_batch(
        "CREATE TABLE setup_failure (
            missing_user INTEGER REFERENCES users(id) DEFERRABLE INITIALLY DEFERRED
         );
         CREATE TRIGGER fail_first_commit AFTER INSERT ON users BEGIN
            INSERT INTO setup_failure VALUES (-1);
         END;",
    )
    .unwrap();
    let initial = app.raw_config();
    let mut config = initial.clone();
    let admin = prepare_admin(
        &json!({
            "authorizedEmail":"owner@example.org", "authMethod":"google",
            "googleClientId":"test", "googleClientSecret":"test-secret"
        }),
        &mut config,
    )
    .await
    .unwrap();
    assert!(claim(&app, &admin, &config).is_err());
    assert_eq!(app.raw_config(), initial);
    assert!(!setup_locked(&app, &db).unwrap());
    db.execute_batch("DROP TRIGGER fail_first_commit; DROP TABLE setup_failure;")
        .unwrap();
    claim(&app, &admin, &config).unwrap();
    assert!(app.configured());
    assert!(has_users(&db).unwrap());
}

#[tokio::test]
async fn failed_claim_never_removes_changed_config_or_a_claimed_installation() {
    let (_dir, app) = fixture();
    let db = app.db().unwrap();
    let config = app.raw_config();
    let path = app.data.join("config.json");
    let (staged, _) = app.stage_config(&config).unwrap();
    let installed = staged.persist_noclobber(&path).unwrap();
    let original = fs::read(&path).unwrap();
    db.execute("INSERT INTO users(email) VALUES ('owner')", [])
        .unwrap();
    assert!(undo_failed_claim(&app, &installed, &config).is_err());
    assert_eq!(fs::read(&path).unwrap(), original);
    db.execute("DELETE FROM users WHERE email='owner'", [])
        .unwrap();
    fs::write(&path, b"edited externally").unwrap();
    assert!(undo_failed_claim(&app, &installed, &config).is_err());
    assert_eq!(fs::read(&path).unwrap(), b"edited externally");
    #[cfg(unix)]
    {
        // A byte-for-byte replacement is still another writer's file.
        fs::write(&path, &original).unwrap();
        fs::rename(&path, app.data.join("previous")).unwrap();
        fs::write(&path, &original).unwrap();
        assert!(undo_failed_claim(&app, &installed, &config).is_err());
        assert_eq!(fs::read(&path).unwrap(), original);
    }
    assert!(setup_locked(&app, &db).unwrap());
}

#[tokio::test]
async fn setup_preserves_avatar_and_creates_only_one_admin() {
    let (_dir, app) = fixture();
    let api = test_router(&app);
    let (_, status) = request(&api, "GET", "/api/setup/status", json!(null)).await;
    assert_eq!(status["setupComplete"], false);
    let (_, branding) = request(&api, "GET", "/api/branding", json!(null)).await;
    assert_eq!(branding["siteName"], "Galleria");
    let (status, _) = request(&api, "PUT", "/api/branding", json!({"siteName":"change"})).await;
    assert_eq!(status, StatusCode::UNAUTHORIZED);

    let mut image = Cursor::new(Vec::new());
    DynamicImage::new_rgb8(30, 15)
        .write_to(&mut image, ImageFormat::Png)
        .unwrap();
    let mut form = b"--boundary\r\nContent-Disposition: form-data; name=\"avatar\"; filename=\"avatar.png\"\r\nContent-Type: image/png\r\n\r\n".to_vec();
    form.extend(image.into_inner());
    form.extend_from_slice(b"\r\n--boundary--\r\n");
    let upload = Request::post("/api/setup/upload-avatar")
        .header("Content-Type", "multipart/form-data; boundary=boundary")
        .body(Body::from(form))
        .unwrap();
    let response = api.clone().oneshot(upload).await.unwrap();
    assert_eq!(response.status(), StatusCode::OK);
    let avatar = app.data.join("photos/avatar.png");
    let original = fs::read(&avatar).unwrap();
    assert_eq!(image::image_dimensions(&avatar).unwrap(), (512, 512));
    assert_eq!(
        image::image_dimensions(app.data.join("photos/avatar-header.webp")).unwrap(),
        (80, 80)
    );
    let icon = fs::read(app.data.join("icons/favicon.ico")).unwrap();
    assert_eq!(
        u32::from_le_bytes(icon[14..18].try_into().unwrap()) as usize,
        icon.len() - 22
    );

    let input = json!({"siteName":"Your Name","adminName":"Owner","adminUsername":"owner","adminPassword":"test-password","authMethod":"password", "primaryColor":"#010203","secondaryColor":"#aBcDef"});
    let mut bad = input.clone();
    bad["primaryColor"] = json!("invalid");
    assert_eq!(
        request(&api, "POST", "/api/setup/initialize", bad).await.0,
        StatusCode::BAD_REQUEST
    );
    let (status, result) = request(&api, "POST", "/api/setup/initialize", input.clone()).await;
    assert_eq!(status, StatusCode::OK, "{result}");
    assert_eq!(result["requiresRestart"], false);
    assert_eq!(
        request(&api, "POST", "/api/setup/initialize", input)
            .await
            .0,
        StatusCode::CONFLICT
    );
    let config = app.raw_config();
    assert_eq!(config["branding"]["primaryColor"], "#010203");
    assert_eq!(config["branding"]["secondaryColor"], "#aBcDef");
    assert_eq!(config["environment"]["auth"]["authorizedEmails"], json!([]));
    assert_eq!(
        config["environment"]["auth"]["sessionSecret"]
            .as_str()
            .unwrap()
            .len(),
        64
    );
    assert_eq!(fs::read(avatar).unwrap(), original);
    let db = app.db().unwrap();
    let hash: String = db
        .query_row(
            "SELECT password_hash FROM users WHERE email='owner' AND role='admin'",
            [],
            |row| row.get(0),
        )
        .unwrap();
    assert!(bcrypt::verify("test-password", hash.as_str()).unwrap());
}

#[tokio::test]
async fn google_setup_and_legacy_email_identifiers() {
    let (_dir, app) = fixture();
    let mut config = app.raw_config();
    let mut input = json!({"authorizedEmail":"owner@example.com", "authMethod":"google"});
    assert!(prepare_admin(&input, &mut config).await.is_err());
    input["googleClientId"] = json!("test");
    input["googleClientSecret"] = json!("test-secret");
    let admin = prepare_admin(&input, &mut config).await.unwrap();
    assert_eq!(admin.login, "owner@example.com");
    assert!(admin.password_hash.is_none());
    assert_eq!(
        config["environment"]["auth"]["authorizedEmails"],
        json!(["owner@example.com"])
    );
    assert_eq!(config["environment"]["auth"]["google"]["enabled"], true);

    let legacy = json!({"authorizedEmail":"owner@example.com", "authMethod":"password", "adminName":"Owner", "adminPassword":"legacy-password"});
    let admin = prepare_admin(&legacy, &mut config).await.unwrap();
    assert_eq!(admin.login, "owner@example.com");
    assert!(admin.password_hash.is_some());
    assert_eq!(config["environment"]["auth"]["google"]["clientSecret"], "");
}
