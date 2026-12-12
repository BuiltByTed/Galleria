use super::*;
use axum::{
    body::{Body, to_bytes},
    http::{Request, StatusCode},
    middleware,
};
use std::{fs, path::PathBuf};
use tempfile::TempDir;
use tower::ServiceExt;

fn fixture() -> (TempDir, App, Connection) {
    let data = tempfile::tempdir().unwrap();
    let root = PathBuf::from(env!("CARGO_MANIFEST_DIR"))
        .parent()
        .unwrap()
        .to_owned();
    let app = App::new(root, data.path().to_owned()).unwrap();
    let db = app.db().unwrap();
    (data, app, db)
}

#[test]
fn creation_and_partial_reorders_are_atomic() {
    let (_data, _app, mut db) = fixture();
    assert!(create_folder(&db, &json!({"name": "../Private"})).is_err());
    assert!(create_folder(&db, &json!({"name": "New", "published": true})).is_err());
    let created = create_folder(&db, &json!({"name": " New "})).unwrap();
    assert_eq!(created["published"], false);
    assert_eq!(created["name"], "New");
    assert!(create_folder(&db, &json!({"name": "New"})).is_err());
    assert!(publish_folder(&mut db, "New", true).is_err());
    let terms = |name: &str| {
        json!({"folderOrders": [
            {"name":"New", "sort_order": 2}, {"name": name, "sort_order": 3}
        ]})
    };
    for invalid in ["New", "Missing"] {
        let error = sort_folders(&mut db, &terms(invalid)).unwrap_err();
        assert_eq!(error.status, StatusCode::CONFLICT);
        assert_eq!(
            row(&db, "SELECT sort_order FROM album_folders", [])
                .unwrap()
                .unwrap()["sort_order"],
            Value::Null
        );
    }
    create_folder(&db, &json!({"name": "Other"})).unwrap();
    sort_folders(&mut db, &terms("Other")).unwrap();
    assert_eq!(
        row(
            &db,
            "SELECT sort_order FROM album_folders WHERE name = 'New'",
            []
        )
        .unwrap()
        .unwrap()["sort_order"],
        2
    );
}

#[test]
fn release_keeps_legacy_contents_private_and_moving_last_member_hides_folder() {
    let (_data, _app, mut db) = fixture();
    db.execute_batch(
        "INSERT INTO album_folders(id,name) VALUES (1,'Old'), (2,'New');
        INSERT INTO albums(name,published,folder_id) VALUES ('A',1,1), ('B',0,2);",
    )
    .unwrap();
    release_folder(&mut db, "Old").unwrap();
    assert!(!crate::access::published(&db, "A").unwrap());
    publish_folder(&mut db, "New", true).unwrap();
    assert!(crate::access::published(&db, "B").unwrap());
    move_album_to_folder(&mut db, "A", Some(2), false).unwrap();
    assert!(!crate::access::published(&db, "A").unwrap());
    move_album_to_folder(&mut db, "B", None, true).unwrap();
    assert!(folder(&db, "New").unwrap().1);
    move_album_to_folder(&mut db, "A", None, false).unwrap();
    assert!(!folder(&db, "New").unwrap().1);
}

fn populate(db: &Connection) {
    db.execute_batch(
        "INSERT INTO album_folders(id,name) VALUES (1,'Group');
        INSERT INTO albums(name,published,folder_id) VALUES ('A',1,1), ('B',0,1);
        INSERT INTO image_metadata(id,album,filename,media_type)
            VALUES (1,'A','photo.jpg','photo'),(2,'B','movie.mp4','video');
        INSERT INTO share_links(album,secret_key,video_id) VALUES('B','link',2);",
    )
    .unwrap();
}

#[test]
fn batch_deletion_restores_every_directory_and_link_on_failure_then_purges_on_success() {
    let (data, app, mut db) = fixture();
    populate(&db);
    let albums = ["A".to_owned(), "B".to_owned()];
    let roots = [
        "photos",
        "optimized/thumbnail",
        "optimized/modal",
        "optimized/download",
        "video",
    ];
    for root in roots {
        for album in &albums {
            let dir = data.path().join(root).join(album);
            fs::create_dir_all(&dir).unwrap();
            fs::write(dir.join("file"), b"data").unwrap();
        }
    }
    db.execute_batch(
        "CREATE TRIGGER stop BEFORE DELETE ON album_folders
        BEGIN SELECT RAISE(ABORT, 'simulated database error'); END;",
    )
    .unwrap();
    assert!(delete_managed_albums(&app, &mut db, &albums, Some("Group")).is_err());
    for root in roots {
        for name in &albums {
            assert_eq!(
                fs::read(data.path().join(root).join(name).join("file")).unwrap(),
                b"data"
            );
        }
    }
    assert_eq!(members(&db, 1).unwrap(), albums);
    assert_eq!(
        rows(&db, "SELECT * FROM image_metadata", []).unwrap().len(),
        2
    );
    assert_eq!(rows(&db, "SELECT * FROM share_links", []).unwrap().len(), 1);
    db.execute_batch("DROP TRIGGER stop").unwrap();
    delete_managed_albums(&app, &mut db, &albums, Some("Group")).unwrap();
    for root in roots {
        assert_eq!(fs::read_dir(data.path().join(root)).unwrap().count(), 0);
    }
    for table in ["albums", "album_folders", "image_metadata", "share_links"] {
        assert!(
            rows(&db, &format!("SELECT * FROM {table}"), [])
                .unwrap()
                .is_empty()
        );
    }
}

#[cfg(unix)]
#[test]
fn batch_deletion_rejects_linked_variants_and_malformed_legacy_names() {
    use std::os::unix::fs::symlink;
    let (data, app, mut db) = fixture();
    populate(&db);
    fs::create_dir_all(data.path().join("photos/A")).unwrap();
    fs::create_dir_all(data.path().join("optimized/thumbnail")).unwrap();
    let outside = tempfile::tempdir().unwrap();
    fs::write(outside.path().join("test"), b"unrelated").unwrap();
    symlink(outside.path(), data.path().join("optimized/thumbnail/B")).unwrap();
    let failed =
        delete_managed_albums(&app, &mut db, &["A".into(), "B".into()], Some("Group")).unwrap_err();
    assert_eq!(failed.body["failedAlbums"], json!(["B"]));
    assert!(data.path().join("photos/A").is_dir());
    assert!(outside.path().join("test").is_file());
    db.execute("UPDATE albums SET name = '..' WHERE name = 'B'", [])
        .unwrap();
    assert!(
        delete_managed_albums(&app, &mut db, &["A".into(), "..".into()], Some("Group")).is_err()
    );
    assert!(data.path().join("photos/A").is_dir());
}

#[test]
fn metadata_preserves_unsupplied_fields_and_refuses_missing_media() {
    use super::metadata::write_metadata;
    let (data, app, mut db) = fixture();
    db.execute("INSERT INTO albums(name) VALUES ('A')", [])
        .unwrap();
    fs::create_dir_all(data.path().join("photos/A")).unwrap();
    let both = json!({"title": "Sunrise", "description": "Beach"});
    assert_eq!(
        write_metadata(&app, &mut db, "A", "clip.MOV", &both, true)
            .unwrap_err()
            .status,
        StatusCode::NOT_FOUND
    );
    fs::write(data.path().join("photos/A/clip.MOV"), b"test").unwrap();
    write_metadata(&app, &mut db, "A", "clip.MOV", &both, true).unwrap();
    for invalid in [json!({"title":42}), json!({}), json!({"description":[]})] {
        assert_eq!(
            write_metadata(&app, &mut db, "A", "clip.MOV", &invalid, false)
                .unwrap_err()
                .status,
            StatusCode::BAD_REQUEST
        );
    }
    write_metadata(&app, &mut db, "A", "clip.MOV", &json!({"title": ""}), false).unwrap();
    let item = row(&db, "SELECT * FROM image_metadata", [])
        .unwrap()
        .unwrap();
    assert_eq!(item["media_type"], "video");
    assert!(item["title"].is_null());
    assert_eq!(item["description"], "Beach");
    write_metadata(
        &app,
        &mut db,
        "A",
        "clip.MOV",
        &json!({"description": null}),
        true,
    )
    .unwrap();
    let item = row(&db, "SELECT * FROM image_metadata", [])
        .unwrap()
        .unwrap();
    assert!(item["description"].is_null());
    #[cfg(unix)]
    {
        std::os::unix::fs::symlink("clip.MOV", data.path().join("photos/A/pointer.mp4")).unwrap();
        assert!(write_metadata(&app, &mut db, "A", "pointer.mp4", &both, true).is_err());
    }
}

async fn request(router: &Router, method: &str, uri: &str, status: StatusCode) -> Value {
    json_request(router, method, uri, status, json!({})).await
}

async fn json_request(
    router: &Router,
    method: &str,
    uri: &str,
    status: StatusCode,
    body: Value,
) -> Value {
    let req = Request::builder()
        .method(method)
        .uri(uri)
        .header("content-type", "application/json")
        .body(Body::from(body.to_string()))
        .unwrap();
    let response = router.clone().oneshot(req).await.unwrap();
    assert_eq!(response.status(), status, "{method} {uri}");
    if uri.starts_with("/api/image-metadata") {
        assert_eq!(response.headers()["cache-control"], "private, no-store");
    }
    serde_json::from_slice(&to_bytes(response.into_body(), 1_000_000).await.unwrap()).unwrap()
}

#[tokio::test]
async fn anonymous_metadata_scope_is_limited_by_folder_and_video_share() {
    let (_dir, app, db) = fixture();
    populate(&db);
    let key = "a".repeat(64);
    let album_key = "b".repeat(64);
    db.execute("UPDATE share_links SET secret_key = ?", [&key])
        .unwrap();
    db.execute(
        "INSERT INTO share_links(album,secret_key) VALUES ('B',?)",
        [&album_key],
    )
    .unwrap();
    db.execute_batch(
        "INSERT INTO image_metadata(album, filename) VALUES ('B','sibling.jpg');
        INSERT INTO albums(name,published) VALUES ('Public',1);
        INSERT INTO image_metadata(album, filename) VALUES ('Public','available.jpg');",
    )
    .unwrap();
    let router = routes()
        .layer(middleware::from_fn_with_state(
            app.clone(),
            crate::session::middleware,
        ))
        .with_state(app);
    let path = "/api/image-metadata";
    for query in ["".to_string(), format!("?key={key}")] {
        let visible = request(
            &router,
            "GET",
            &format!("{path}/all{query}"),
            StatusCode::OK,
        )
        .await;
        assert_eq!(visible.as_array().unwrap().len(), 1);
        assert_eq!(visible[0]["album"], "Public");
    }
    let visible = request(
        &router,
        "GET",
        &format!("{path}/all?key={album_key}"),
        StatusCode::OK,
    )
    .await;
    assert_eq!(visible.as_array().unwrap().len(), 3);
    for target in ["album/B", "B/sibling.jpg", "A/photo.jpg"] {
        request(
            &router,
            "GET",
            &format!("{path}/{target}?key={key}"),
            StatusCode::FORBIDDEN,
        )
        .await;
    }
    let item = request(
        &router,
        "GET",
        &format!("{path}/B/movie.mp4?key={key}"),
        StatusCode::OK,
    )
    .await;
    assert_eq!(item["filename"], "movie.mp4");
    request(
        &router,
        "DELETE",
        &format!("{path}/B/movie.mp4?key={key}"),
        StatusCode::UNAUTHORIZED,
    )
    .await;
    request(&router, "GET", "/api/folders", StatusCode::UNAUTHORIZED).await;
    request(
        &router,
        "DELETE",
        "/api/folders/sort-order",
        StatusCode::UNAUTHORIZED,
    )
    .await;
}

fn signed_in(app: &App, role: &str) -> Router {
    let mut session = Session::anonymous(app.clone());
    session.user = Some(crate::User {
        id: 1,
        email: "test@example.com".into(),
        name: None,
        role: role.into(),
        profile: json!({}),
    });
    routes().layer(Extension(session)).with_state(app.clone())
}

#[tokio::test]
async fn folder_and_metadata_writes_are_manager_only_even_for_legacy_paths() {
    use axum::http::StatusCode as Status;
    let (_dir, app, db) = fixture();
    populate(&db);
    let viewer = signed_in(&app, "viewer");
    let folders = request(&viewer, "GET", "/api/folders", Status::OK).await;
    assert_eq!(folders[0]["published"], false);
    for (method, uri) in [
        ("POST", "/api/folders"),
        ("PATCH", "/api/folders/Group/publish"),
        ("PATCH", "/api/folders/none/albums/A"),
        ("DELETE", "/api/folders/Group?deleteAlbums=true"),
        ("PUT", "/api/folders/sort-order"),
        ("PUT", "/api/image-metadata/A/photo.jpg"),
        ("DELETE", "/api/image-metadata/A/photo.jpg"),
        ("POST", "/api/image-metadata"),
    ] {
        request(&viewer, method, uri, Status::FORBIDDEN).await;
    }
    let manager = signed_in(&app, "manager");
    request(&manager, "PATCH", "/api/folders/none/albums/A", Status::OK).await;
    assert!(!crate::access::published(&db, "A").unwrap());
    let result = json_request(
        &manager,
        "PATCH",
        "/api/folders/Group/publish",
        Status::OK,
        json!({"published":true}),
    )
    .await;
    assert_eq!(result["albumsUpdated"], 1);
    assert!(crate::access::published(&db, "B").unwrap());
    let uri = "/api/image-metadata/A/photo.jpg";
    json_request(&manager, "PUT", uri, Status::OK, json!({"title":"Test"})).await;
    assert_eq!(
        request(&viewer, "GET", uri, Status::OK).await["title"],
        "Test"
    );
    request(&manager, "DELETE", uri, Status::OK).await;
    request(&viewer, "GET", uri, Status::NOT_FOUND).await;
}
