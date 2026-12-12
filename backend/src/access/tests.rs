use super::*;
use crate::User;
use axum::{
    body::{Body, to_bytes},
    http::{Request, StatusCode},
};
use serde_json::json;
use std::{fs, path::PathBuf};
use tempfile::TempDir;
use tower::ServiceExt;

fn fixture() -> (TempDir, App, String) {
    let data = tempfile::tempdir().unwrap();
    let root = PathBuf::from(env!("CARGO_MANIFEST_DIR"))
        .parent()
        .unwrap()
        .to_owned();
    let app = App::new(root, data.path().to_owned()).unwrap();
    let db = app.db().unwrap();
    db.execute_batch(
        "INSERT INTO albums(name) VALUES ('Private'),('Other');
         INSERT INTO image_metadata(id,album,filename,media_type)
         VALUES (1,'Private','Photo.jpg','photo'),(2,'Private','Film.mp4','video'),
                (3,'Private','Other.mp4','video');",
    )
    .unwrap();
    let key = "f".repeat(64);
    db.execute(
        "INSERT INTO share_links(album,secret_key,video_id)
                VALUES ('Private',?1,2)",
        [&key],
    )
    .unwrap();
    for (name, contents) in [
        ("photos/avatar.png", "avatar"),
        ("optimized/thumbnail/Private/Photo.jpg", "photo"),
        ("optimized/thumbnail/Private/Film.jpg", "poster"),
        ("optimized/modal/Private/Film.jpg", "large poster"),
        ("optimized/download/Private/Photo.jpg", "download"),
        (
            "video/Private/Film.mp4/master.m3u8",
            "#EXTM3U\n720p/playlist.m3u8\n",
        ),
        (
            "video/Private/Film.mp4/720p/playlist.m3u8",
            "#EXTM3U\nsegment000.ts\n",
        ),
        ("video/Private/Film.mp4/720p/segment000.ts", "segment"),
        ("video/Private/Film.mp4/original.mp4", "0123456789"),
    ] {
        let file = data.path().join(name);
        fs::create_dir_all(file.parent().unwrap()).unwrap();
        fs::write(file, contents).unwrap();
    }
    (data, app, key)
}

fn with_session(app: &App, role: Option<&str>) -> Router {
    let mut session = Session::anonymous(app.clone());
    session.user = role.map(|role| User {
        id: 1,
        email: "test@example.test".into(),
        role: role.into(),
        name: None,
        profile: json!({}),
    });
    routes().layer(Extension(session)).with_state(app.clone())
}

async fn get_path(router: &Router, path: &str) -> Response {
    router
        .clone()
        .oneshot(Request::get(path).body(Body::empty()).unwrap())
        .await
        .unwrap()
}

async fn text(response: Response) -> String {
    let data = to_bytes(response.into_body(), 2048).await.unwrap();
    String::from_utf8(data.to_vec()).unwrap()
}

#[test]
fn share_expiration_rejects_corrupt_dates_and_accepts_sqlite_utc() {
    for value in [
        json!(false),
        json!(123),
        json!(""),
        json!("invalid"),
        json!("2020-01-01T00:00:00Z"),
    ] {
        assert!(expired(&value));
    }
    for value in [
        Value::Null,
        json!("2099-01-01T00:00:00.000Z"),
        json!("2099-01-01 00:00:00"),
    ] {
        assert!(!expired(&value));
    }
}

#[test]
fn unpublished_folders_deny_anonymous_access_and_album_keys_stay_scoped() {
    let (_data, app, _) = fixture();
    let session = Session::anonymous(app.clone());
    let db = app.db().unwrap();
    db.execute_batch(
        "INSERT INTO album_folders(id,name,published) VALUES(1,'Folder',0);
         UPDATE albums SET folder_id=1,published=1 WHERE name='Private';",
    )
    .unwrap();
    assert!(!published(&db, "Private").unwrap());
    assert!(!allowed(&db, &session, "Private", None, None).unwrap());
    let key = "a".repeat(64);
    db.execute(
        "INSERT INTO share_links(album,secret_key) VALUES ('Private',?1)",
        [&key],
    )
    .unwrap();
    assert!(allowed(&db, &session, "Private", Some(&key), None).unwrap());
    assert!(!allowed(&db, &session, "Other", Some(&key), None).unwrap());
    db.execute(
        "UPDATE share_links SET expires_at='bad date' WHERE secret_key=?1",
        [&key],
    )
    .unwrap();
    assert!(share(&db, &key).unwrap().is_none());
    db.execute("UPDATE album_folders SET published=1", [])
        .unwrap();
    assert!(published(&db, "Private").unwrap());
}

#[tokio::test]
async fn private_video_keys_are_scoped_to_one_film_and_its_unique_poster() {
    let (_data, app, key) = fixture();
    let router = with_session(&app, None);
    for path in [
        "/optimized/thumbnail/Private/Photo.jpg",
        "/optimized/download/Private/Photo.jpg",
        "/optimized/download/Private/Film.jpg",
        "/api/video/Private/Other.mp4/master.m3u8",
    ] {
        assert_eq!(
            get_path(&router, &format!("{path}?key={key}"))
                .await
                .status(),
            StatusCode::FORBIDDEN
        );
    }
    let root = "/api/video/Private/Film.mp4";
    let poster = format!("/optimized/thumbnail/Private/Film.jpg?key={key}");
    let segment = format!("{root}/720p/segment000.ts?key={key}");
    let master = get_path(&router, &format!("{root}/master.m3u8?key={key}")).await;
    assert_eq!(master.headers()[header::CACHE_CONTROL], "private, no-store");
    assert_eq!(
        text(master).await,
        format!("#EXTM3U\n720p/playlist.m3u8?key={key}\n")
    );
    let variant = get_path(&router, &format!("{root}/720p/playlist.m3u8?key={key}")).await;
    assert_eq!(
        text(variant).await,
        format!("#EXTM3U\nsegment000.ts?key={key}\n")
    );
    let part = get_path(&router, &segment).await;
    assert_eq!(part.headers()[header::CONTENT_TYPE], "video/mp2t");
    assert_eq!(text(part).await, "segment");
    assert_eq!(text(get_path(&router, &poster).await).await, "poster");
    let tiers = get_path(&router, &format!("{root}/resolutions?key={key}")).await;
    let tiers: Value = serde_json::from_str(&text(tiers).await).unwrap();
    assert_eq!(tiers["resolutions"], json!(["720p"]));
    app.db()
        .unwrap()
        .execute(
            "INSERT INTO image_metadata(album,filename) VALUES('Private','film.JPG')",
            [],
        )
        .unwrap();
    assert_eq!(
        get_path(&router, &poster).await.status(),
        StatusCode::FORBIDDEN
    );
    app.db()
        .unwrap()
        .execute("DELETE FROM share_links WHERE secret_key=?1", [&key])
        .unwrap();
    assert_eq!(
        get_path(&router, &segment).await.status(),
        StatusCode::FORBIDDEN
    );
}

#[tokio::test]
async fn original_video_supports_seeking_and_rejects_unauthorized_or_invalid_ranges() {
    let (_data, app, _) = fixture();
    let url = "/api/video/Private/Film.mp4/original.mp4";
    let guest = with_session(&app, None);
    let viewer = with_session(&app, Some("viewer"));
    let manager = with_session(&app, Some("manager"));
    assert_eq!(
        get_path(&guest, url).await.status(),
        StatusCode::UNAUTHORIZED
    );
    assert_eq!(get_path(&viewer, url).await.status(), StatusCode::FORBIDDEN);
    for (range, bytes) in [
        ("bytes=-3", "789"),
        ("bytes=8-100", "89"),
        ("bytes=0-2", "012"),
        ("bytes=-20", "0123456789"),
        ("bytes=7-", "789"),
    ] {
        let req = Request::get(url)
            .header(header::RANGE, range)
            .body(Body::empty())
            .unwrap();
        let response = manager.clone().oneshot(req).await.unwrap();
        assert_eq!(response.status(), StatusCode::PARTIAL_CONTENT);
        assert_eq!(text(response).await, bytes);
    }
    for range in [
        "bytes=3-2",
        "bytes=10-",
        "bytes=-0",
        "bytes=0-1,5-7",
        "bytes=wat",
    ] {
        let req = Request::get(url)
            .header(header::RANGE, range)
            .body(Body::empty())
            .unwrap();
        let response = manager.clone().oneshot(req).await.unwrap();
        assert_eq!(response.status(), StatusCode::RANGE_NOT_SATISFIABLE);
        assert_eq!(response.headers()[header::CONTENT_RANGE], "bytes */10");
    }
    let req = Request::head(url)
        .header(header::RANGE, "bytes=2-3")
        .body(Body::empty())
        .unwrap();
    let head = manager.oneshot(req).await.unwrap();
    assert_eq!(head.headers()[header::CONTENT_RANGE], "bytes 2-3/10");
    assert_eq!(head.headers()[header::CONTENT_LENGTH], "2");
    assert_eq!(text(head).await, "");
}

#[tokio::test]
async fn public_avatar_fallback_and_image_visibility_follow_the_current_files_and_settings() {
    let (dir, app, _) = fixture();
    let router = with_session(&app, None);
    let fallback = get_path(&router, "/photos/avatar-header.webp?v=1").await;
    assert_eq!(fallback.headers()[header::CONTENT_TYPE], "image/png");
    assert_eq!(
        fallback.headers()[header::CACHE_CONTROL],
        "public, max-age=31536000, immutable"
    );
    assert_eq!(text(fallback).await, "avatar");

    let endpoint = "/optimized/thumbnail/Private/Photo.jpg";
    app.db()
        .unwrap()
        .execute("UPDATE albums SET published=1,downloads_enabled=0", [])
        .unwrap();
    let response = get_path(&router, endpoint).await;
    let etag = response.headers()[header::ETAG].clone();
    assert_eq!(text(response).await, "photo");
    let req = Request::get(endpoint)
        .header(header::IF_NONE_MATCH, etag)
        .body(Body::empty())
        .unwrap();
    assert_eq!(
        router.clone().oneshot(req).await.unwrap().status(),
        StatusCode::NOT_MODIFIED
    );
    assert_eq!(
        get_path(&router, "/optimized/download/Private/Photo.jpg")
            .await
            .status(),
        StatusCode::FORBIDDEN
    );
    app.db()
        .unwrap()
        .execute("UPDATE albums SET published=0", [])
        .unwrap();
    assert_eq!(
        get_path(&router, endpoint).await.status(),
        StatusCode::FORBIDDEN
    );
    let file = dir.path().join("optimized/thumbnail/Private/Photo.jpg");
    fs::remove_file(&file).unwrap();
    let logged_in = with_session(&app, Some("admin"));
    assert_eq!(
        get_path(&logged_in, endpoint).await.status(),
        StatusCode::NOT_FOUND
    );
    #[cfg(unix)]
    {
        std::os::unix::fs::symlink(dir.path().join("photos/avatar.png"), file).unwrap();
        assert!(!get_path(&logged_in, endpoint).await.status().is_success());
    }
}

#[tokio::test]
async fn moved_video_does_not_grant_access_to_replacement_content() {
    let (_data, app, key) = fixture();
    let db = app.db().unwrap();
    let old_link = share(&db, &key).unwrap().unwrap();
    assert_eq!(old_link["video_filename"], "Film.mp4");
    db.execute_batch(
        "UPDATE image_metadata SET album='Other' WHERE id=2;
         INSERT INTO image_metadata(album,filename,media_type)
         VALUES ('Private','Film.mp4','video');",
    )
    .unwrap();
    assert!(share(&db, &key).unwrap().is_none());
    let router = with_session(&app, None);
    for endpoint in [
        "/api/video/Private/Film.mp4/master.m3u8",
        "/optimized/modal/Private/Film.jpg",
        "/api/video/Other/Film.mp4/master.m3u8",
    ] {
        assert_eq!(
            get_path(&router, &format!("{endpoint}?key={key}"))
                .await
                .status(),
            StatusCode::FORBIDDEN
        );
    }
    // Even if a restored database contains a mismatched video_id, never
    // widen its scope to the album or to another video's generated files.
    let invalid = "f0".repeat(32);
    db.execute(
        "INSERT INTO share_links (album,secret_key,video_id) VALUES ('Private',?1,2)",
        [&invalid],
    )
    .unwrap();
    assert!(share(&db, &invalid).unwrap().is_none());
}

#[tokio::test]
async fn signing_is_limited_to_known_local_playlist_resources() {
    let (dir, app, key) = fixture();
    let router = with_session(&app, None);
    let input = "#EXTM3U\nhttps://example.test/segment000.ts\n//example.test/720p/playlist.m3u8\n../720p/playlist.m3u8\n720p/playlist.m3u8";
    fs::write(dir.path().join("video/Private/Film.mp4/master.m3u8"), input).unwrap();
    let root = "/api/video/Private/Film.mp4/master.m3u8";
    assert_eq!(
        text(get_path(&router, &format!("{root}?key={key}")).await).await,
        format!("{input}?key={key}")
    );
    app.db()
        .unwrap()
        .execute("UPDATE albums SET published=1", [])
        .unwrap();
    let unrelated = "f0".repeat(32);
    assert_eq!(
        text(get_path(&router, &format!("{root}?key={unrelated}")).await).await,
        input
    );
}
