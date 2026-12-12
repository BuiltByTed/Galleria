use super::*;
use axum::{
    body::{Body, to_bytes},
    http::{Request, StatusCode},
};
use serde_json::{Value, json};
use std::fs;
use tower::ServiceExt;

fn fixture() -> (tempfile::TempDir, App) {
    let temp = tempfile::tempdir().unwrap();
    let app = App::new(temp.path().to_owned(), temp.path().join("data")).unwrap();
    (temp, app)
}

fn api(app: &App, role: Option<&str>) -> Router {
    let mut session = Session::anonymous(app.clone());
    session.user = role.map(|role| crate::User {
        id: 10,
        email: "manager@example.org".into(),
        name: None,
        role: role.to_owned(),
        profile: json!({}),
    });
    routes().layer(Extension(session)).with_state(app.clone())
}

async fn call(router: &Router, route: &str, body: Option<Value>) -> (StatusCode, Value) {
    let mut request = Request::builder().uri(format!("/api/ai-titles/{route}"));
    if body.is_some() {
        request = request
            .method("POST")
            .header("content-type", "application/json");
    }
    let request = request
        .body(Body::from(body.unwrap_or(Value::Null).to_string()))
        .unwrap();
    let response = router.clone().oneshot(request).await.unwrap();
    let status = response.status();
    let bytes = to_bytes(response.into_body(), 8192).await.unwrap();
    (status, serde_json::from_slice(&bytes).unwrap())
}

#[tokio::test]
async fn every_ai_route_requires_manager() {
    let (_dir, app) = fixture();
    for (role, expected) in [
        (None, StatusCode::UNAUTHORIZED),
        (Some("viewer"), StatusCode::FORBIDDEN),
    ] {
        let router = api(&app, role);
        for route in ["status", "availability", "check-missing"] {
            assert_eq!(call(&router, route, None).await.0, expected);
        }
        for route in ["stop", "generate", "generate-single", "retry-photo"] {
            assert_eq!(call(&router, route, Some(json!({}))).await.0, expected);
        }
    }
}

#[tokio::test]
async fn missing_configuration_and_empty_jobs_are_safe() {
    let (_dir, app) = fixture();
    let router = api(&app, Some("manager"));
    assert_eq!(
        call(&router, "availability", None).await.1,
        json!({"configured":false})
    );
    assert_eq!(
        call(&router, "status", None).await.1,
        json!({"running":false})
    );
    assert_eq!(
        call(&router, "generate?reconnect=true", Some(json!({})))
            .await
            .0,
        StatusCode::CONFLICT
    );
    for route in ["generate-single", "retry-photo"] {
        let body = json!({"album":"A","filename":"test.jpg","dryRun":true});
        let (code, error) = call(&router, route, Some(body)).await;
        assert_eq!(code, StatusCode::BAD_REQUEST);
        assert_eq!(error["error"], "OpenAI API key not configured");
    }
    assert!(generate_all(&app, false).await.is_err());
    {
        let _guard = app.config_lock.lock().await;
        let mut config = app.raw_config();
        config["openai"]["apiKey"] = json!("dummy-key");
        app.save_config(&config).unwrap();
    }
    assert_eq!(
        call(&router, "availability", None).await.1,
        json!({"configured":true})
    );
    assert!(
        generate_missing(&app, "A", "test.jpg", "en")
            .await
            .unwrap()
            .is_none()
    );
    generate_all(&app, false).await.unwrap();
}

#[tokio::test]
async fn reencodes_private_metadata_and_counts_blank_titles() {
    let (_dir, app) = fixture();
    let router = api(&app, Some("admin"));
    app.db()
        .unwrap()
        .execute_batch(
            "INSERT INTO albums(name) VALUES('A');
         INSERT INTO image_metadata(album, filename, title) VALUES
           ('A','test.jpg',NULL), ('A','empty.jpg',char(9)||'  '), ('A','set.jpg','Title');",
        )
        .unwrap();
    let item = Media::get(&app.db().unwrap(), "A", "test.jpg").unwrap();
    assert_eq!(
        call(&router, "check-missing", None).await.1,
        json!({"hasMissingTitles":true,"missingCount":2})
    );
    let directory = app.data.join("photos/A");
    fs::create_dir_all(&directory).unwrap();
    let photo = image::DynamicImage::new_rgb8(650, 325);
    let mut original = crate::photos::jpeg(&photo, 1024, 90).unwrap();
    // Insert a JPEG COM segment before the encoded frame.
    original.splice(2..2, b"\xff\xfe\0\x0eprivate note".iter().copied());
    fs::write(directory.join("test.jpg"), &original).unwrap();
    let (jpeg, _) = item.thumbnail(&app).await.unwrap();
    assert!(!jpeg.windows(12).any(|s| s == b"private note"));
    let image = image::load_from_memory(&jpeg).unwrap();
    assert_eq!((image.width(), image.height()), (512, 256));
}

#[test]
fn english_upload_titles_preserve_names_and_minor_words() {
    assert_eq!(
        upload_title("the city of NYC at night"),
        "The City of NYC at Night"
    );
    assert_eq!(
        upload_title("an iPhone in the snow"),
        "An iPhone in the Snow"
    );
}
