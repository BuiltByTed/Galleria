use super::*;
use axum::{body::Body, http::Request};
use tempfile::tempdir;
use tower::ServiceExt;

fn library() -> Connection {
    let db = Connection::open_in_memory().unwrap();
    db.execute_batch(include_str!("../schema/tables.sql"))
        .unwrap();
    db.execute_batch(
        "INSERT INTO album_folders (id, name, published) VALUES (1, 'Hidden', 0), (2, 'Open', 1);
         INSERT INTO albums (name, published, show_on_homepage, downloads_enabled, folder_id, sort_order)
         VALUES ('Spring trip', 1, 1, 0, 2, 1), ('Archive', 1, 0, 1, NULL, NULL),
                ('Draft', 0, 1, 1, NULL, 2), ('Secret', 1, 1, 1, 1, 3),
                ('HOMEPAGE', 1, 1, 1, NULL, 4), ('../bad', 1, 1, 1, NULL, 5);
         INSERT INTO image_metadata (album, filename, title, media_type)
         VALUES ('Spring trip', 'my-movie.mp4', NULL, 'video'),
                ('Archive', 'old.jpg', 'Older', 'photo'),
                ('Draft', 'draft.jpg', NULL, 'photo'),
                ('Secret', 'secret.jpg', NULL, 'photo'),
                ('HOMEPAGE', 'collision.jpg', NULL, 'photo'),
                ('../bad', 'unsafe.jpg', NULL, 'photo');"
    ).unwrap();
    db
}

fn read(dir: &Path, name: &str) -> Value {
    serde_json::from_slice(&fs::read(dir.join(name)).unwrap()).unwrap()
}

#[test]
fn regeneration_respects_visibility_download_flags_and_revocation() {
    let mut db = library();
    let root = tempdir().unwrap();
    let data = root.path();
    let dir = data.join(EXPORT_DIR);
    assert_eq!(read_status(data).unwrap()["exists"], false);
    assert_eq!(publish(&mut db, data, false).unwrap(), 2);
    let metadata = read_status(data).unwrap();
    assert_eq!(metadata["exists"], true);
    assert_eq!(metadata["albumCount"], 2);
    assert_eq!(metadata["albums"], json!(["Spring trip", "Archive"]));
    assert_eq!(read(&dir, "albums-list.json"), metadata["albums"]);
    assert_eq!(
        read(&dir, "Spring trip.json"),
        json!([["my-movie.mp4", "my movie", 1, null, 0]])
    );
    assert_eq!(
        read(&dir, "Archive.json"),
        json!([["old.jpg", "Older", 0, null, 1]])
    );
    assert_eq!(
        read(&dir, "homepage.json"),
        json!({
            "shuffle": false, "photos": [["my-movie.mp4", "my movie", "Spring trip", 1, null, 0]]
        })
    );
    assert!(!dir.join("Secret.json").exists());
    assert!(!dir.join("Draft.json").exists());
    assert!(!data.join("bad.json").exists());

    db.execute_batch(
        "UPDATE album_folders SET published = 0; DELETE FROM albums WHERE name = 'Archive';",
    )
    .unwrap();
    fs::write(dir.join("README"), "unrelated").unwrap();
    assert_eq!(publish(&mut db, data, true).unwrap(), 0);
    assert!(!dir.join("Spring trip.json").exists());
    assert!(!dir.join("Archive.json").exists());
    assert_eq!(
        read(&dir, "homepage.json"),
        json!({"shuffle": true, "photos": []})
    );
    assert_eq!(read_status(data).unwrap()["albums"], json!([]));
    assert_eq!(fs::read_to_string(dir.join("README")).unwrap(), "unrelated");
}

#[test]
fn sitemap_uses_live_visibility_and_encoded_album_urls() {
    let db = library();
    let site = "https://gallery.example:9443";
    let urls = || sitemap_xml(site, &public_albums(&db).unwrap());
    let initial = urls();
    assert_eq!(initial.matches("<url>").count(), 4);
    assert!(initial.contains("<loc>https://gallery.example:9443/album/Spring%20trip</loc>"));
    assert!(initial.contains("<loc>https://gallery.example:9443/license</loc>"));
    assert!(!initial.contains("Secret"));
    db.execute("UPDATE albums SET published = 0", []).unwrap();
    assert_eq!(urls().matches("<url>").count(), 2);
}

#[test]
fn failed_query_leaves_the_last_good_export_intact() {
    let mut db = library();
    let data = tempdir().unwrap();
    publish(&mut db, data.path(), true).unwrap();
    let before = read_status(data.path()).unwrap();
    db.execute_batch("DROP TABLE image_metadata;").unwrap();
    assert!(publish(&mut db, data.path(), false).is_err());
    assert_eq!(read_status(data.path()).unwrap(), before);
}

#[test]
fn competing_exporters_read_the_database_after_obtaining_the_lock() {
    use std::{sync::mpsc, thread, time::Duration};
    let root = tempdir().unwrap();
    let data = root.path();
    let dir = data.join(EXPORT_DIR);
    fs::create_dir(&dir).unwrap();
    let lock = fs::File::create_new(dir.join(".export.lock")).unwrap();
    lock.lock().unwrap();
    let database = data.join("albums.sqlite");
    let db = Connection::open(&database).unwrap();
    db.execute_batch(include_str!("../schema/tables.sql"))
        .unwrap();
    db.execute(
        "INSERT INTO albums (name, published) VALUES ('Spring', 1)",
        [],
    )
    .unwrap();
    thread::scope(|scope| {
        let (sender, receiver) = mpsc::channel();
        scope.spawn(move || {
            let mut other = Connection::open(&database).unwrap();
            sender.send(()).unwrap();
            let count = publish(&mut other, data, false).unwrap();
            sender.send(()).unwrap();
            assert_eq!(count, 0);
        });
        receiver.recv().unwrap();
        assert_eq!(
            receiver.recv_timeout(Duration::from_millis(50)),
            Err(mpsc::RecvTimeoutError::Timeout)
        );
        db.execute("UPDATE albums SET published = 0", []).unwrap();
        drop(lock);
        receiver.recv_timeout(Duration::from_secs(5)).unwrap();
    });
    assert_eq!(read_status(data).unwrap()["albumCount"], 0);
}

#[cfg(unix)]
#[test]
fn symlinks_cannot_redirect_exports_or_status_reads() {
    use std::os::unix::fs::symlink;
    let mut db = library();
    let root = tempdir().unwrap();
    let data = root.path();
    let dir = data.join(EXPORT_DIR);
    let other = tempdir().unwrap();
    symlink(other.path(), &dir).unwrap();
    assert!(publish(&mut db, data, true).is_err());
    assert!(read_status(data).is_err());
    assert!(fs::read_dir(other.path()).unwrap().next().is_none());

    fs::remove_file(&dir).unwrap();
    fs::create_dir(&dir).unwrap();
    let target = other.path().join("private");
    fs::write(&target, "unchanged").unwrap();
    symlink(&target, dir.join(".export.lock")).unwrap();
    assert!(publish(&mut db, data, true).is_err());
    fs::remove_file(dir.join(".export.lock")).unwrap();
    symlink(&target, dir.join("Archive.json")).unwrap();
    symlink(&target, dir.join("_metadata.json")).unwrap();
    assert!(read_status(data).is_err());
    publish(&mut db, data, true).unwrap();
    assert_eq!(fs::read_to_string(target).unwrap(), "unchanged");
    assert!(!dir.join("Archive.json").is_symlink());
    assert_eq!(read_status(data).unwrap()["albumCount"], 2);
}

#[tokio::test]
async fn anonymous_clients_cannot_generate_exports_or_inspect_status() {
    let root = tempdir().unwrap();
    let app = App::new(root.path().to_owned(), root.path().join("data")).unwrap();
    let session = Session::anonymous(app.clone());
    let router = routes().layer(Extension(session)).with_state(app);
    for (method, endpoint) in [
        ("GET", "status"),
        ("POST", "generate"),
        ("POST", "regenerate"),
    ] {
        let request = Request::builder()
            .method(method)
            .uri(format!("/api/static-json/{endpoint}"))
            .body(Body::empty())
            .unwrap();
        let response = router.clone().oneshot(request).await.unwrap();
        assert_eq!(response.status(), StatusCode::UNAUTHORIZED);
    }
}

#[tokio::test]
async fn manager_can_refresh_but_cannot_invoke_the_admin_command() {
    let root = tempdir().unwrap();
    let app = App::new(root.path().to_owned(), root.path().join("data")).unwrap();
    let mut session = Session::anonymous(app.clone());
    session.user = Some(crate::User {
        id: 1,
        name: None,
        email: "manager@example.test".to_owned(),
        role: "manager".to_owned(),
        profile: json!({}),
    });
    let router = routes().layer(Extension(session)).with_state(app.clone());
    let request = |method: &str, endpoint: &str| {
        Request::builder()
            .method(method)
            .uri(format!("/api/static-json/{endpoint}"))
            .body(Body::empty())
            .unwrap()
    };
    let response = router
        .clone()
        .oneshot(request("POST", "generate"))
        .await
        .unwrap();
    assert_eq!(response.status(), StatusCode::FORBIDDEN);
    // Album writers can await a refresh before releasing their media guard.
    let _media = app.media_lock.lock().await;
    let response = tokio::time::timeout(
        std::time::Duration::from_secs(5),
        router.clone().oneshot(request("POST", "regenerate")),
    )
    .await
    .unwrap()
    .unwrap();
    assert_eq!(response.status(), StatusCode::OK);
    let response = router.oneshot(request("GET", "status")).await.unwrap();
    assert_eq!(response.status(), StatusCode::OK);
    assert_eq!(
        response.headers()[header::CACHE_CONTROL],
        "private, no-store"
    );
    let body = axum::body::to_bytes(response.into_body(), 4096)
        .await
        .unwrap();
    assert_eq!(
        serde_json::from_slice::<Value>(&body).unwrap()["exists"],
        true
    );
}

#[tokio::test]
async fn robots_points_to_the_same_origin_as_the_sitemap() {
    let root = tempdir().unwrap();
    let app = App::new(root.path().to_owned(), root.path().join("data")).unwrap();
    let info = RequestInfo {
        ip: "127.0.0.1".into(),
        origin: "https://test.example:8443".into(),
        secure: true,
    };
    let base = origin(&app, &info);
    let router = routes().layer(Extension(info)).with_state(app);
    for (path, expected) in [
        ("/robots.txt", format!("Sitemap: {base}/sitemap.xml")),
        ("/sitemap.xml", format!("<loc>{base}/</loc>")),
    ] {
        let request = Request::get(path).body(Body::empty()).unwrap();
        let response = router.clone().oneshot(request).await.unwrap();
        assert_eq!(response.status(), StatusCode::OK);
        assert_eq!(response.headers()[header::CACHE_CONTROL], "no-store");
        let body = axum::body::to_bytes(response.into_body(), 4096)
            .await
            .unwrap();
        assert!(std::str::from_utf8(&body).unwrap().contains(&expected));
    }
}
