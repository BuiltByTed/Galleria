use super::*;
use std::path::Path as FsPath;
use tempfile::{TempDir, tempdir};

fn fixture() -> (TempDir, App, Connection) {
    let temp = tempdir().unwrap();
    let data = temp.path().join("data");
    fs::create_dir_all(&data).unwrap();
    let app = App::new(temp.path().to_owned(), data).unwrap();
    let db = app.db().unwrap();
    for name in ["Source", "Dest"] {
        db.execute("INSERT INTO albums(name) VALUES(?)", [name])
            .unwrap();
        fs::create_dir_all(app.data.join("photos").join(name)).unwrap();
    }
    (temp, app, db)
}

fn file(base: &FsPath, path: &str) {
    let file = base.join(path);
    fs::create_dir_all(file.parent().unwrap()).unwrap();
    fs::write(file, path).unwrap();
}

#[test]
fn valid_components_and_legacy_poster_conflicts() {
    assert!(valid_album("Lake 2025_07-01"));
    for invalid in ["", "..", "./Photos", "A/B", "File\\Name", " Hidden", "A\tB"] {
        assert!(!valid_album(invalid));
    }
    for invalid in [
        "../file.jpg",
        "file.png/other.png",
        ".private.mp4",
        "photo.jpg\u{0}",
        "index.html",
    ] {
        assert!(!is_media(invalid));
    }
    for name in ["Homepage", "ALBUMS-list", "_metadata"] {
        assert!(reserved(name));
    }
    let dir = tempdir().unwrap();
    file(dir.path(), "my_video.MOV");
    assert!(poster_conflict(dir.path(), "My_Video.jpg").unwrap());
    assert!(poster_conflict(dir.path(), "my_video.webm").unwrap());
    assert!(!poster_conflict(dir.path(), "my_video.MOV").unwrap());
    assert!(!poster_conflict(dir.path(), "my_video.png").unwrap());
}

#[test]
fn rename_restores_files_on_sql_failure_then_preserves_links_on_success() {
    let (_temp, app, mut db) = fixture();
    for relative in [
        "photos/Source/clip.mov",
        "optimized/thumbnail/Source/clip.jpg",
        "video/Source/clip.mov/master.m3u8",
    ] {
        file(&app.data, relative);
    }
    db.execute_batch(
        "
      INSERT INTO image_metadata(album,filename,media_type) VALUES('Source','clip.mov','video');
      INSERT INTO share_links(album,secret_key,video_id) VALUES('Source','abc',last_insert_rowid());
      CREATE TRIGGER fail BEFORE UPDATE ON image_metadata BEGIN SELECT RAISE(ABORT,'test'); END;
    ",
    )
    .unwrap();
    let error = rename_on_disk(&app, &mut db, "Source", "Renamed").unwrap_err();
    assert_eq!(error.body["errorCode"], "DATABASE_UPDATE_FAILED");
    assert!(app.data.join("photos/Source/clip.mov").exists());
    assert!(
        app.data
            .join("optimized/thumbnail/Source/clip.jpg")
            .exists()
    );
    assert!(app.data.join("video/Source/clip.mov/master.m3u8").exists());
    assert!(state(&db, "Source").unwrap().is_some());
    db.execute_batch("DROP TRIGGER fail").unwrap();
    rename_on_disk(&app, &mut db, "Source", "Renamed").unwrap();
    assert!(app.data.join("video/Renamed/clip.mov/master.m3u8").exists());
    assert_eq!(
        db.query_row("SELECT album FROM share_links", [], |r| r
            .get::<_, String>(0))
            .unwrap(),
        "Renamed"
    );
}

#[test]
fn stale_media_moves_are_refused_and_successful_moves_append_and_revoke_video_links() {
    let (_temp, app, mut db) = fixture();
    file(&app.data, "photos/Source/Clip.MOV");
    file(&app.data, "optimized/thumbnail/Source/Clip.jpg");
    file(&app.data, "video/Source/Clip.MOV/master.m3u8");
    db.execute_batch("
      UPDATE albums SET published=1 WHERE name='Dest';
      INSERT INTO image_metadata(album,filename) VALUES('Dest','Z.jpg');
      INSERT INTO image_metadata(album,filename,title,media_type) VALUES('Source','Clip.MOV','Title','video');
      INSERT INTO share_links(album,secret_key,video_id) VALUES('Source','abc',last_insert_rowid());
    ").unwrap();
    let result =
        transfer_media(&app, &mut db, "Source", "Dest", "Clip.MOV", Some(false)).unwrap_err();
    assert_eq!(result.body["code"], "DESTINATION_VISIBILITY_CHANGED");
    assert!(app.data.join("photos/Source/Clip.MOV").is_file());
    file(&app.data, "photos/Dest/Clip.jpg");
    let conflict =
        transfer_media(&app, &mut db, "Source", "Dest", "Clip.MOV", Some(true)).unwrap_err();
    assert_eq!(conflict.body["code"], "POSTER_CONFLICT");
    fs::remove_file(app.data.join("photos/Dest/Clip.jpg")).unwrap();
    transfer_media(&app, &mut db, "Source", "Dest", "Clip.MOV", Some(true)).unwrap();
    assert!(app.data.join("video/Dest/Clip.MOV/master.m3u8").exists());
    assert!(app.data.join("optimized/thumbnail/Dest/Clip.jpg").exists());
    let row = crate::row(&db, "SELECT * FROM image_metadata WHERE title='Title'", [])
        .unwrap()
        .unwrap();
    assert_eq!(row["sort_order"], 1);
    assert_eq!(row["album"], "Dest");
    assert!(
        crate::row(&db, "SELECT * FROM share_links", [])
            .unwrap()
            .is_none()
    );
}

#[test]
fn delete_uses_exact_name_and_rolls_back_on_sql_error() {
    let (_temp, app, mut db) = fixture();
    file(&app.data, "photos/Source/My Photo.jpg");
    file(&app.data, "photos/Source/my_photo.jpg");
    file(&app.data, "optimized/modal/Source/my_photo.jpg");
    db.execute_batch(
        "
      INSERT INTO image_metadata(album,filename) VALUES('Source','my_photo.jpg');
      CREATE TRIGGER fail BEFORE DELETE ON image_metadata BEGIN SELECT RAISE(ABORT,'test'); END;
    ",
    )
    .unwrap();
    assert!(remove_media(&app, &mut db, "Source", "my_photo.jpg").is_err());
    assert!(app.data.join("photos/Source/my_photo.jpg").exists());
    assert!(
        app.data
            .join("optimized/modal/Source/my_photo.jpg")
            .exists()
    );
    db.execute_batch("DROP TRIGGER fail").unwrap();
    remove_media(&app, &mut db, "Source", "my_photo.jpg").unwrap();
    assert!(app.data.join("photos/Source/My Photo.jpg").exists());
    assert!(!app.data.join("photos/Source/my_photo.jpg").exists());
    assert!(
        !app.data
            .join("optimized/modal/Source/my_photo.jpg")
            .exists()
    );
}

#[cfg(unix)]
#[test]
fn reject_symlinked_directories_before_touching_originals() {
    use std::os::unix::fs::symlink;
    let (_temp, app, mut db) = fixture();
    file(&app.data, "photos/Source/player.jpg");
    file(&app.data, "other/player.jpg");
    fs::create_dir_all(app.data.join("optimized/thumbnail")).unwrap();
    symlink(
        app.data.join("other"),
        app.data.join("optimized/thumbnail/Source"),
    )
    .unwrap();
    assert!(remove_media(&app, &mut db, "Source", "player.jpg").is_err());
    assert!(app.data.join("photos/Source/player.jpg").exists());
    assert!(app.data.join("other/player.jpg").exists());
}

#[test]
fn published_destination_requires_matching_state_and_private_folders_cannot_publish() {
    let (_temp, app, mut db) = fixture();
    db.execute(
        "INSERT INTO album_folders(name,published) VALUES('Family',0)",
        [],
    )
    .unwrap();
    assert!(
        move_into_folder(
            &mut db,
            "Source",
            &json!({"folderName":"Family","expectedPublished":true})
        )
        .is_err()
    );
    assert!(require_album(&db, "Source").unwrap().folder_public);
    move_into_folder(
        &mut db,
        "Source",
        &json!({"folderName":"Family","expectedPublished":false}),
    )
    .unwrap();
    assert_eq!(
        set_visibility(&app, &mut db, "Source", Change::Publish(true))
            .unwrap_err()
            .status,
        StatusCode::CONFLICT
    );
    move_into_folder(&mut db, "Source", &json!({"folder_id":null})).unwrap();
    let (_, updated) = set_visibility(
        &app,
        &mut db,
        "Source",
        Change::Visibility {
            published: false,
            homepage: true,
            downloads: false,
        },
    )
    .unwrap();
    assert!(!updated.published && !updated.homepage && !updated.downloads);
}

#[test]
fn stale_orders_rollback_and_prepend_keeps_concurrent_uploads() {
    let (_temp, _app, mut db) = fixture();
    db.execute_batch("
      INSERT INTO image_metadata(album,filename,sort_order) VALUES('Source','c.jpg',0),('Source','b.jpg',1),('Source','a.webp',NULL);
    ").unwrap();
    let stale = json!({"photoOrder":[{"filename":"b.jpg"},{"filename":"gone.png"}]});
    assert!(reorder_photos(&mut db, "Source", &stale).is_err());
    let order = json!({"prepend":true, "photoOrder":[{"filename":"a.webp"}]});
    reorder_photos(&mut db, "Source", &order).unwrap();
    let items = crate::rows(
        &db,
        "SELECT filename FROM image_metadata ORDER BY sort_order",
        [],
    )
    .unwrap();
    assert_eq!(
        items
            .iter()
            .map(|r| r["filename"].as_str().unwrap())
            .collect::<Vec<_>>(),
        ["a.webp", "c.jpg", "b.jpg"]
    );
    let duplicates =
        json!({"albumOrders":[{"name":"Source","sort_order":0},{"name":"Source","sort_order":1}]});
    assert!(reorder_albums(&mut db, &duplicates).is_err());
    assert!(
        crate::row(&db, "SELECT * FROM albums WHERE sort_order IS NOT NULL", [])
            .unwrap()
            .is_none()
    );
}

#[tokio::test]
async fn routes_require_management_role_and_allow_literal_sort_order_album_deletion() {
    use axum::{body::Body, http::Request};
    use tower::ServiceExt;
    let (_temp, app, db) = fixture();
    let mut session = Session::anonymous(app.clone());
    let router = |session| routes().layer(Extension(session)).with_state(app.clone());
    let delete = || {
        Request::delete("/api/albums/sort-order")
            .body(Body::empty())
            .unwrap()
    };
    assert_eq!(
        router(session.clone())
            .oneshot(delete())
            .await
            .unwrap()
            .status(),
        StatusCode::UNAUTHORIZED
    );
    session.user = Some(crate::User {
        id: 1,
        name: None,
        email: "manager".into(),
        role: "manager".into(),
        profile: json!({}),
    });
    let request = Request::post("/api/albums")
        .header("content-type", "application/json")
        .body(Body::from(r#"{"name":"sort-order"}"#))
        .unwrap();
    assert_eq!(
        router(session.clone())
            .oneshot(request)
            .await
            .unwrap()
            .status(),
        StatusCode::OK
    );
    assert!(app.data.join("photos/sort-order").is_dir());
    assert_eq!(
        router(session).oneshot(delete()).await.unwrap().status(),
        StatusCode::OK
    );
    assert!(state(&db, "sort-order").unwrap().is_none());
    assert!(!app.data.join("photos/sort-order").exists());
}
