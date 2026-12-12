use super::*;
use axum::{
    body::{Body, to_bytes},
    extract::FromRequest,
    http::{Request, header},
    middleware,
};
use image::{DynamicImage, ImageFormat};
use std::io::Cursor;
use tempfile::{TempDir, tempdir};
use tower::ServiceExt;

#[test]
fn upload_names_are_normalized_once_and_safe() {
    assert_eq!(
        normalized_name("IMG_123-jULY & sam (2).JPG").unwrap(),
        "Img 123 July And Sam 2.jpg"
    );
    assert_eq!(normalized_name("a,b.WeBp").unwrap(), "A And B.webp");
    let long = normalized_name(&format!("{}.mkv", "b".repeat(300))).unwrap();
    assert_eq!(long.len(), 234);
    for bad in [
        "",
        ".jpg",
        "file.php",
        "a.jpg.exe",
        "a/../file.mp4",
        "a\\file.png",
        "a\0b.gif",
    ] {
        assert!(normalized_name(bad).is_err(), "{bad}");
    }
}

#[test]
fn publication_preserves_originals_and_reserves_pending_video_posters() {
    let db = Connection::open_in_memory().unwrap();
    db.execute_batch(
        "CREATE TABLE image_metadata(album TEXT,filename TEXT);
        INSERT INTO image_metadata VALUES('A','Trip.MOV'),('B','Trip.png');",
    )
    .unwrap();
    let root = tempdir().unwrap();
    let folder = root.path().join("A");
    let stage = root.path().join("new");
    fs::create_dir(&folder).unwrap();
    fs::write(&stage, b"new").unwrap();
    fs::write(folder.join("TRIP 2.jpg"), b"old").unwrap();
    for (request, expected) in [
        ("Trip.mp4", "Trip 3.mp4"),
        ("Trip.jpg", "Trip 4.jpg"),
        ("Trip.webm", "Trip 5.webm"),
        ("Trip.png", "Trip.png"),
        ("Trip.png", "Trip 2.png"),
    ] {
        let name = publish(&db, "A", &folder, &stage, request).unwrap();
        assert_eq!(name, expected);
        assert_eq!(fs::read(folder.join(name)).unwrap(), b"new");
    }
    assert_eq!(fs::read(folder.join("TRIP 2.jpg")).unwrap(), b"old");
    assert!(publish(&db, "A", &folder, &stage, "../Other.mp4").is_err());
}

#[test]
fn notification_fires_once_per_batch_and_resets_after_inactivity() {
    let mut batch = Batch::default();
    let now = Instant::now();
    for start in [now, now + WINDOW] {
        for i in 1..=LARGE_BATCH + 1 {
            assert_eq!(batch.record(start), i == LARGE_BATCH);
        }
    }
}

fn encoded_image(format: ImageFormat) -> Vec<u8> {
    let mut out = Cursor::new(Vec::new());
    DynamicImage::new_rgb8(64, 32)
        .write_to(&mut out, format)
        .unwrap();
    out.into_inner()
}

#[test]
fn images_are_checked_by_content_and_extension() {
    let dir = tempdir().unwrap();
    let staged = dir.path().join("temporary");
    fs::write(&staged, encoded_image(ImageFormat::Png)).unwrap();
    assert!(multipart::validate_image(&staged, "A.png").is_ok());
    assert!(multipart::validate_image(&staged, "A.jpg").is_err());
    fs::write(&staged, b"\xff\xd8\xff").unwrap();
    assert!(multipart::validate_image(&staged, "A.jpg").is_err());
}

fn form_request(uri: &str, cookie: &str, field: &str, data: &[u8], extra: &str) -> Request<Body> {
    let mut body = format!("--sep\r\nContent-Disposition: form-data; name=\"{field}\"; filename=\"scene.webp\"\r\nContent-Type: image/webp\r\n\r\n").into_bytes();
    body.extend_from_slice(data);
    body.extend_from_slice(format!("\r\n{extra}--sep--\r\n").as_bytes());
    Request::post(uri)
        .header(header::COOKIE, cookie)
        .header(header::CONTENT_TYPE, "multipart/form-data; boundary=sep")
        .body(Body::from(body))
        .unwrap()
}

#[tokio::test]
async fn late_language_and_invalid_forms_clean_up_staged_files() {
    let dir = tempdir().unwrap();
    let photos = dir.path().join("photos");
    fs::create_dir(&photos).unwrap();
    let parse =
        |extra: &str| Multipart::from_request(form_request("/", "", "photo", b"bytes", extra), &());
    let language = "--sep\r\nContent-Disposition: form-data; name=\"language\"\r\n\r\npt-BR\r\n";
    let value = multipart::read(dir.path(), parse(language).await.unwrap(), false)
        .await
        .unwrap();
    assert_eq!(value.language, "pt-BR");
    assert_eq!(fs::read(value.file.path()).unwrap(), b"bytes");
    drop(value);
    let duplicate = "--sep\r\nContent-Disposition: form-data; name=\"photo\"; filename=\"b.png\"\r\nContent-Type: image/png\r\n\r\nabc\r\n";
    for extra in [
        duplicate.to_owned(),
        language.repeat(11),
        language.replace("pt-BR", &"x".repeat(10241)),
    ] {
        assert!(
            multipart::read(dir.path(), parse(&extra).await.unwrap(), false)
                .await
                .is_err()
        );
        assert_eq!(fs::read_dir(&photos).unwrap().count(), 0);
    }
}

// Exercise the live session check as well as the initial manager role check.
async fn fixture() -> (TempDir, Router, String, App) {
    let dir = tempdir().unwrap();
    let app = App::new(dir.path().to_owned(), dir.path().join("data")).unwrap();
    app.db()
        .unwrap()
        .execute_batch(
            "INSERT INTO albums(name) VALUES('Clips');
        INSERT INTO users(id,email,role) VALUES(7,'test@example.test','manager');",
        )
        .unwrap();
    fs::create_dir_all(app.data.join("photos/Clips")).unwrap();
    fs::write(app.data.join("photos/Clips/Scene.mp4"), b"fixture").unwrap();
    let router = routes()
        .route(
            "/test-session",
            post(|Extension(session): Extension<Session>| async move {
                session.login(7);
            }),
        )
        .layer(middleware::from_fn_with_state(
            app.clone(),
            crate::session::middleware,
        ))
        .with_state(app.clone());
    let response = router
        .clone()
        .oneshot(Request::post("/test-session").body(Body::empty()).unwrap())
        .await
        .unwrap();
    let cookie = response.headers()[header::SET_COOKIE]
        .to_str()
        .unwrap()
        .split(';')
        .next()
        .unwrap()
        .to_owned();
    (dir, router, cookie, app)
}

#[tokio::test]
async fn manager_upload_keeps_original_and_returns_job_id() {
    let (dir, router, cookie, _) = fixture().await;
    let bytes = encoded_image(ImageFormat::WebP);
    let request = |auth| form_request("/api/albums/Clips/upload", auth, "photo", &bytes, "");
    assert_eq!(
        router.clone().oneshot(request("")).await.unwrap().status(),
        StatusCode::UNAUTHORIZED
    );
    let response = router.oneshot(request(&cookie)).await.unwrap();
    let status = response.status();
    let result: Value =
        serde_json::from_slice(&to_bytes(response.into_body(), 4096).await.unwrap()).unwrap();
    assert_eq!(status, StatusCode::OK, "{result}");
    assert_eq!(result["filename"], "Scene.webp");
    assert_eq!(result["mediaType"], "photo");
    assert!(
        result["jobId"]
            .as_str()
            .unwrap()
            .starts_with("Clips/Scene.webp:")
    );
    assert_eq!(
        fs::read(dir.path().join("data/photos/Clips/Scene.webp")).unwrap(),
        bytes
    );
    let preview = dir.path().join("data/optimized/thumbnail/Clips/Scene.webp");
    tokio::time::timeout(Duration::from_secs(15), async {
        while !preview.is_file() {
            tokio::time::sleep(Duration::from_millis(25)).await;
        }
    })
    .await
    .unwrap();
}

#[tokio::test]
async fn custom_poster_requires_a_video_and_checks_collisions() {
    let (dir, router, cookie, _) = fixture().await;
    let bytes = encoded_image(ImageFormat::WebP);
    let request = |name| {
        form_request(
            &format!("/api/albums/Clips/video/{name}/upload-thumbnail"),
            &cookie,
            "thumbnail",
            &bytes,
            "",
        )
    };
    for (name, status) in [("Scene.jpg", 400), ("Missing.mp4", 404), ("Scene.mp4", 200)] {
        assert_eq!(
            router
                .clone()
                .oneshot(request(name))
                .await
                .unwrap()
                .status(),
            status
        );
    }
    let poster = dir.path().join("data/optimized/thumbnail/Clips/Scene.jpg");
    assert_eq!(image::image_dimensions(&poster).unwrap(), (64, 32));
    let previous = fs::read(&poster).unwrap();
    fs::write(
        dir.path().join("data/photos/Clips/scene.JPG"),
        b"another photo",
    )
    .unwrap();
    assert_eq!(
        router.oneshot(request("Scene.mp4")).await.unwrap().status(),
        StatusCode::CONFLICT
    );
    assert_eq!(fs::read(poster).unwrap(), previous);
}

#[tokio::test]
async fn seek_preserves_both_posters_when_no_frame_exists() {
    let (dir, router, cookie, _) = fixture().await;
    let video = dir.path().join("data/video/Clips/Scene.mp4");
    fs::create_dir_all(&video).unwrap();
    let fixture = std::process::Command::new("ffmpeg")
        .args([
            "-nostdin",
            "-loglevel",
            "error",
            "-f",
            "lavfi",
            "-i",
            "color=blue:size=64x32:duration=1",
            "-c:v",
            "mpeg4",
            "-threads",
            "1",
        ])
        .arg(video.join("original.mp4"))
        .status();
    if matches!(fixture, Err(ref err) if err.kind() == ErrorKind::NotFound) {
        return;
    }
    assert!(fixture.unwrap().success());

    let request = |timestamp: Value| {
        Request::post("/api/albums/Clips/video/Scene.mp4/update-thumbnail")
            .header(header::COOKIE, &cookie)
            .header(header::CONTENT_TYPE, "application/json")
            .body(Body::from(json!({ "timestamp": timestamp }).to_string()))
            .unwrap()
    };
    let first = router.clone().oneshot(request(json!(0.25))).await.unwrap();
    assert_eq!(first.status(), StatusCode::OK);
    let result: Value =
        serde_json::from_slice(&to_bytes(first.into_body(), 4096).await.unwrap()).unwrap();
    assert_eq!(result["timestamp"], "0.250");
    let read_pair = || {
        ["thumbnail", "modal"].map(|size| {
            fs::read(
                dir.path()
                    .join(format!("data/optimized/{size}/Clips/Scene.jpg")),
            )
            .unwrap()
        })
    };
    let previous = read_pair();
    for invalid in [json!(5), json!(-1), json!("1.2")] {
        assert_eq!(
            router
                .clone()
                .oneshot(request(invalid))
                .await
                .unwrap()
                .status(),
            StatusCode::BAD_REQUEST
        );
        assert_eq!(read_pair(), previous);
    }
}

#[tokio::test]
async fn role_or_visibility_changes_while_receiving_a_file_cancel_publication() {
    for (change, status) in [
        (
            "UPDATE users SET role='viewer' WHERE id=7",
            StatusCode::UNAUTHORIZED,
        ),
        (
            "UPDATE albums SET published=1 WHERE name='Clips'",
            StatusCode::CONFLICT,
        ),
    ] {
        let (_dir, router, cookie, app) = fixture().await;
        let bytes = encoded_image(ImageFormat::WebP);
        let (parts, body) =
            form_request("/api/albums/Clips/upload", &cookie, "photo", &bytes, "").into_parts();
        let data = app.data.clone();
        let stream = futures_util::stream::once(async move {
            // The body starts streaming only after the initial auth and album snapshot.
            app.db().unwrap().execute(change, []).unwrap();
            to_bytes(body, 16384).await
        });
        let req = Request::from_parts(parts, Body::from_stream(stream));
        assert_eq!(router.oneshot(req).await.unwrap().status(), status);
        assert!(!data.join("photos/Clips/Scene.webp").exists());
    }
}
