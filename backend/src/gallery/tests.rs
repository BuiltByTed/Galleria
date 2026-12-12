use super::*;
use axum::{
    body::{Body, to_bytes},
    http::Request,
};
use tempfile::TempDir;
use tower::ServiceExt;

fn fixture() -> (TempDir, App) {
    let dir = tempfile::tempdir().unwrap();
    let root = std::path::PathBuf::from(env!("CARGO_MANIFEST_DIR"))
        .parent()
        .unwrap()
        .to_owned();
    let app = App::new(root, dir.path().to_owned()).unwrap();
    app.db()
        .unwrap()
        .execute_batch(
            "INSERT INTO album_folders(id,name,published) VALUES(1,'Hidden',0), (2,'Visible',1);
         INSERT INTO albums(name,published,show_on_homepage,downloads_enabled,folder_id)
            VALUES('Hidden Album',1,1,1,1), ('Public',1,1,0,2), ('Private',0,1,1,NULL);
         INSERT INTO image_metadata(id,album,filename,media_type,sort_order,description) VALUES
            (1,'Hidden Album','hidden.jpg','photo',NULL,NULL),
            (2,'Public','B.jpg','photo',NULL,NULL),
            (3,'Public','East_Coast-1.jpg','photo',1,'Blue sea'),
            (4,'Private','Secret.jpg','photo',1,NULL),
            (5,'Private','100%.mp4','video',2,NULL),
            (6,'Private','Other.mov','video',3,NULL);",
        )
        .unwrap();
    for album in ["Public", "Private", "Hidden Album"] {
        fs::create_dir_all(app.data.join("photos").join(album)).unwrap();
    }
    (dir, app)
}

fn router(app: &App, role: Option<&str>) -> Router {
    let mut session = Session::anonymous(app.clone());
    session.user = role.map(|role| crate::User {
        id: 1,
        name: None,
        email: "user@example.test".into(),
        profile: json!({}),
        role: role.into(),
    });
    routes().layer(Extension(session)).with_state(app.clone())
}

async fn read(router: &Router, path: &str, status: StatusCode) -> Value {
    let request = Request::get(path).body(Body::empty()).unwrap();
    let response = router.clone().oneshot(request).await.unwrap();
    assert_eq!(response.status(), status, "{path}");
    assert_eq!(
        response.headers()[header::CACHE_CONTROL],
        "private, no-store"
    );
    serde_json::from_slice(&to_bytes(response.into_body(), 64 * 1024).await.unwrap()).unwrap()
}

#[tokio::test]
async fn lists_visibility_downloads_and_views_are_live() {
    let (_dir, app) = fixture();
    let guest = router(&app, None);
    let viewer = router(&app, Some("viewer"));
    let data = read(&guest, "/api/albums", StatusCode::OK).await;
    assert_eq!(
        data["albums"],
        json!([{"name":"Public","published":true,"show_on_homepage":true,
                                     "folder_id":2,"downloads_enabled":false}])
    );
    assert_eq!(data["folders"].as_array().unwrap().len(), 1);
    let data = read(&viewer, "/api/albums", StatusCode::OK).await;
    assert_eq!(data["albums"][0]["published"], false);
    assert_eq!(data["albums"][1]["photoCount"], 3);
    let home = "/api/albums/homepage/photos-json";
    let data = read(&guest, home, StatusCode::OK).await;
    assert_eq!(
        data["photos"],
        json!([
            [
                "East_Coast-1.jpg",
                "East Coast 1",
                "Public",
                0,
                "Blue sea",
                0
            ],
            ["B.jpg", "B", "Public", 0, null, 0]
        ])
    );
    let expanded = read(&guest, "/api/random-photos", StatusCode::OK).await;
    assert_eq!(expanded.as_array().unwrap().len(), 2);
    assert!(
        expanded
            .as_array()
            .unwrap()
            .iter()
            .all(|v| v["download"] == "")
    );
    read(
        &guest,
        "/api/albums/Hidden%20Album/photos",
        StatusCode::FORBIDDEN,
    )
    .await;
    read(
        &viewer,
        "/api/albums/Hidden%20Album/photos-json",
        StatusCode::NOT_FOUND,
    )
    .await;
    let path = "/api/albums/Public/photos-json";
    let db = app.db().unwrap();
    let views = || {
        db.query_row(
            "SELECT coalesce(sum(view_count), 0) FROM album_view_counts",
            [],
            |r| r.get::<_, i64>(0),
        )
        .unwrap()
    };
    for request in [
        Request::head(path),
        Request::get(path).header("x-meta-injection", "true"),
    ] {
        let response = guest
            .clone()
            .oneshot(request.body(Body::empty()).unwrap())
            .await
            .unwrap();
        assert!(response.status().is_success());
    }
    assert_eq!(views(), 0);
    let compact = read(&guest, path, StatusCode::OK).await;
    assert_eq!(
        compact[0],
        json!(["East_Coast-1.jpg", "East Coast 1", 0, "Blue sea", 0])
    );
    assert_eq!(views(), 1);
    db.execute(
        "UPDATE albums SET downloads_enabled=1 WHERE name='Public'",
        [],
    )
    .unwrap();
    let full = read(&guest, "/api/albums/Public/photos", StatusCode::OK).await;
    assert_eq!(
        full["photos"][0]["download"],
        "/optimized/download/Public/East_Coast-1.jpg"
    );
    assert_eq!(views(), 2);
    db.execute("UPDATE album_folders SET published=0 WHERE id=2", [])
        .unwrap();
    read(&guest, path, StatusCode::FORBIDDEN).await;
    assert_eq!(
        read(&guest, home, StatusCode::OK).await["photos"],
        json!([])
    );
}

#[tokio::test]
async fn shares_remain_scoped_and_expire() {
    let (_dir, app) = fixture();
    let guest = router(&app, None);
    let db = app.db().unwrap();
    let key = "a".repeat(64);
    db.execute(
        "INSERT INTO share_links(album, secret_key, video_id) VALUES('Private', ?1, 5)",
        [&key],
    )
    .unwrap();
    let shared = format!("/api/shared/{key}");
    let data = read(&guest, &shared, StatusCode::OK).await;
    assert_eq!(data["videoFilename"], "100%.mp4");
    assert_eq!(data["photos"].as_array().unwrap().len(), 1);
    assert_eq!(data["photos"][0]["id"], "Private/100%.mp4");
    assert_eq!(
        data["photos"][0]["thumbnail"],
        "/optimized/thumbnail/Private/100%25.jpg"
    );
    assert_eq!(data["photos"][0]["download"], "");
    assert!(!data.to_string().contains(&key));
    let private = format!("/api/albums/Private/photos?key={key}");
    read(&guest, &private, StatusCode::FORBIDDEN).await;
    for route in [
        "/api/photos/Private/Secret.jpg/exif",
        "/api/videos/Private/Other.mov/metadata",
    ] {
        read(&guest, &format!("{route}?key={key}"), StatusCode::FORBIDDEN).await;
    }
    db.execute(
        "UPDATE share_links SET expires_at = '2001-01-01T00:00:00Z'",
        [],
    )
    .unwrap();
    assert_eq!(
        read(&guest, &shared, StatusCode::GONE).await["expired"],
        true
    );
    db.execute(
        "UPDATE share_links SET expires_at = NULL, video_id = NULL",
        [],
    )
    .unwrap();
    let full = read(&guest, &private, StatusCode::OK).await;
    assert_eq!(full["published"], false);
    assert_eq!(full["photos"].as_array().unwrap().len(), 3);
    db.execute("DELETE FROM share_links", []).unwrap();
    read(&guest, &shared, StatusCode::NOT_FOUND).await;
}

#[tokio::test]
async fn only_managers_import_existing_directories_and_imports_start_private() {
    let (_dir, app) = fixture();
    let db = app.db().unwrap();
    db.execute_batch("DELETE FROM image_metadata; DELETE FROM albums;")
        .unwrap();
    for name in ["_metadata", "homepage", "albums-list", "invalid.name"] {
        fs::create_dir_all(app.data.join("photos").join(name)).unwrap();
    }
    for role in [None, Some("viewer")] {
        let data = read(&router(&app, role), "/api/albums", StatusCode::OK).await;
        assert_eq!(data["albums"], json!([]));
    }
    let manager = router(&app, Some("manager"));
    let lock = app.media_lock.lock().await;
    let data = read(&manager, "/api/albums", StatusCode::OK).await;
    assert_eq!(data["albums"], json!([]));
    drop(lock);
    let data = read(&manager, "/api/albums", StatusCode::OK).await;
    let albums = data["albums"].as_array().unwrap();
    assert_eq!(albums.len(), 3);
    assert!(albums.iter().all(|a| a["published"] == false));
}

#[tokio::test]
async fn photo_metadata_hides_owner_and_limits_coordinates_to_managers() {
    use exif::{Field, In, Tag, Value as Data, experimental::Writer};
    use std::io::Cursor;
    let (_dir, app) = fixture();
    let coords = Data::Rational(vec![(25, 1).into(), (30, 1).into(), (0, 1).into()]);
    let fields = [
        (Tag::Make, Data::Ascii(vec![b"Camera".to_vec()])),
        (Tag::Artist, Data::Ascii(vec![b"Private".to_vec()])),
        (
            Tag::DateTimeOriginal,
            Data::Ascii(vec![b"2024:01:03 21:15:00".to_vec()]),
        ),
        (Tag::GPSLatitudeRef, Data::Ascii(vec![b"N".to_vec()])),
        (Tag::GPSLatitude, coords.clone()),
        (Tag::GPSLongitudeRef, Data::Ascii(vec![b"W".to_vec()])),
        (Tag::GPSLongitude, coords),
    ]
    .map(|(tag, value)| Field {
        tag,
        ifd_num: In::PRIMARY,
        value,
    });
    let mut writer = Writer::new();
    for field in &fields {
        writer.push_field(field);
    }
    let mut bytes = Cursor::new(Vec::new());
    writer.write(&mut bytes, false).unwrap();
    let tiff = bytes.into_inner();
    let mut jpeg = vec![0xff, 0xd8, 0xff, 0xe1];
    jpeg.extend_from_slice(&(8 + tiff.len() as u16).to_be_bytes());
    jpeg.extend_from_slice(b"Exif\0\0");
    jpeg.extend_from_slice(&tiff);
    jpeg.extend_from_slice(&[0xff, 0xd9]);
    fs::write(app.data.join("photos/Public/B.jpg"), jpeg).unwrap();
    let path = "/api/photos/Public/B.jpg/exif";
    for role in [None, Some("viewer")] {
        let exif = read(&router(&app, role), path, StatusCode::OK).await;
        assert_eq!(
            exif,
            json!({"Make":"Camera", "DateTimeOriginal":"2024-01-03T21:15:00"})
        );
    }
    let exif = read(&router(&app, Some("manager")), path, StatusCode::OK).await;
    assert_eq!(exif["latitude"], 25.5);
    assert_eq!(exif["longitude"], -25.5);
    assert!(exif.get("Artist").is_none());
    let guest = router(&app, None);
    read(
        &guest,
        "/api/photos/Private/missing.jpg/exif",
        StatusCode::FORBIDDEN,
    )
    .await;
    read(
        &guest,
        "/api/photos/Public/missing.jpg/exif",
        StatusCode::NOT_FOUND,
    )
    .await;
    #[cfg(unix)]
    {
        std::os::unix::fs::symlink("B.jpg", app.data.join("photos/Public/East_Coast-1.jpg"))
            .unwrap();
        read(
            &guest,
            "/api/photos/Public/East_Coast-1.jpg/exif",
            StatusCode::NOT_FOUND,
        )
        .await;
    }
}

#[test]
fn legacy_album_publication_matches_path_rules() {
    let db = Connection::open_in_memory().unwrap();
    db.execute_batch("CREATE TABLE album_folders(id INTEGER, published INTEGER);")
        .unwrap();
    let mut visible = db
        .prepare(&format!(
            "SELECT ({VISIBLE}) FROM (SELECT ?1 AS name, 1 AS published, ?2 AS folder_id) a"
        ))
        .unwrap();
    for name in [
        "Album",
        "Conference 2020",
        "Under_score-2",
        "-",
        "../path",
        ".hidden",
        " ",
        "",
        "leading ",
        " trailing",
        "A\0B",
        "Café",
        "_METADATA",
        "ALBUMS-list",
        "HomePage",
        &"a".repeat(240),
        &"a".repeat(241),
    ] {
        let public = visible
            .query_row((name, None::<i64>), |r| r.get::<_, bool>(0))
            .unwrap();
        assert_eq!(
            public,
            crate::albums::valid_album(name) && !crate::albums::reserved(name),
            "{name:?}"
        );
    }
    assert!(
        !visible
            .query_row(("Orphan", 404), |r| r.get::<_, bool>(0))
            .unwrap()
    );
}

#[tokio::test]
async fn scoped_video_metadata_uses_original_and_requires_grant() {
    use std::process::Command;
    if !["ffmpeg", "ffprobe"].into_iter().all(|tool| {
        Command::new(tool)
            .arg("-version")
            .output()
            .is_ok_and(|output| output.status.success())
    }) {
        return;
    }
    let (_dir, app) = fixture();
    let video = app.data.join("photos/Private/100%.mp4");
    let result = Command::new("ffmpeg")
        .args([
            "-nostdin",
            "-loglevel",
            "error",
            "-f",
            "lavfi",
            "-i",
            "color=s=96x64:r=10:d=0.5",
            "-c:v",
            "mpeg4",
            "-threads",
            "1",
        ])
        .arg(video)
        .output()
        .unwrap();
    assert!(
        result.status.success(),
        "{}",
        String::from_utf8_lossy(&result.stderr)
    );
    let guest = router(&app, None);
    let path = "/api/videos/Private/100%25.mp4/metadata";
    read(&guest, path, StatusCode::FORBIDDEN).await;
    let key = "c".repeat(64);
    app.db()
        .unwrap()
        .execute(
            "INSERT INTO share_links(album, secret_key, video_id) VALUES('Private', ?1, 5)",
            [&key],
        )
        .unwrap();
    let data = read(&guest, &format!("{path}?key={key}"), StatusCode::OK).await;
    assert_eq!(
        data,
        json!({"width":96, "height":64, "duration":0.5, "rotation":0})
    );
}
