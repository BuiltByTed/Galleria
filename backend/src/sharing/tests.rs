use super::*;
use axum::{
    body::{Body, to_bytes},
    http::{Request, header::CONTENT_TYPE},
};
use image::{Rgb, RgbImage};
use std::fs;
use tower::ServiceExt;

fn seed(db: &Connection) {
    db.execute_batch(
        "INSERT INTO albums(name) VALUES ('Private'), ('Elsewhere');
         INSERT INTO image_metadata(album, filename, media_type) VALUES
         ('Private','private.jpg','photo'),('Private','clip.mp4','video'),
         ('Private','other.mp4','video'),('Elsewhere','missing.mp4','video');",
    )
    .unwrap();
}

fn database() -> Connection {
    let db = Connection::open_in_memory().unwrap();
    db.execute_batch("PRAGMA foreign_keys = ON;").unwrap();
    db.execute_batch(include_str!("../schema/tables.sql"))
        .unwrap();
    db.execute_batch(include_str!("../schema/indexes.sql"))
        .unwrap();
    seed(&db);
    db
}

#[test]
fn expiration_is_elapsed_utc_and_rejects_bad_lifetimes() {
    let now = DateTime::parse_from_rfc3339("2026-03-08T01:59:00-05:00")
        .unwrap()
        .to_utc();
    assert_eq!(expires_at(&json!(null), now).unwrap(), None);
    assert_eq!(
        expires_at(&json!(60), now).unwrap().as_deref(),
        Some("2026-03-08T07:59:00.000Z")
    );
    for minutes in [
        json!(0),
        json!(-1),
        json!("60"),
        json!(false),
        json!(0.5),
        json!(1e15),
    ] {
        assert_eq!(
            expires_at(&minutes, now).unwrap_err().status,
            StatusCode::BAD_REQUEST
        );
    }
}

#[test]
fn invalid_video_requests_never_create_album_links() {
    let mut db = database();
    for filename in [
        json!(null),
        json!(12),
        json!(""),
        json!("../clip.mp4"),
        json!("a\\b.mp4"),
    ] {
        let result = create_link(
            &mut db,
            &json!({"album":"Private","videoFilename":filename}),
        );
        assert_eq!(result.unwrap_err().status, StatusCode::BAD_REQUEST);
    }
    for filename in ["private.jpg", "missing.mp4"] {
        let result = create_link(
            &mut db,
            &json!({"album":"Private","videoFilename":filename}),
        );
        assert_eq!(result.unwrap_err().status, StatusCode::NOT_FOUND);
    }
    assert_eq!(
        create_link(&mut db, &json!({"album":"Missing"}))
            .unwrap_err()
            .status,
        StatusCode::NOT_FOUND
    );
    assert!(
        list_links(&db, "Private", None).unwrap()["shareLinks"]
            .as_array()
            .unwrap()
            .is_empty()
    );
}

#[test]
fn video_and_album_links_remain_separate_and_moving_a_video_revokes_its_key() {
    let mut db = database();
    let wide = create_link(&mut db, &json!({"album":" Private "})).unwrap();
    let clip = create_link(
        &mut db,
        &json!({"album":"Private","videoFilename":"clip.mp4","expirationMinutes":60}),
    )
    .unwrap();
    let key = clip["secretKey"].as_str().unwrap();
    assert!(access::valid_key(key));
    assert_ne!(clip["secretKey"], wide["secretKey"]);
    let valid = validation(&db, key).unwrap();
    assert_eq!(valid["videoFilename"], "clip.mp4");
    assert!(valid.get("secretKey").is_none());
    let scoped = list_links(&db, "Private", Some("clip.mp4")).unwrap();
    assert_eq!(scoped["shareLinks"].as_array().unwrap().len(), 1);
    assert_eq!(scoped["shareLinks"][0]["id"], clip["id"]);
    assert_eq!(scoped["shareLinks"][0]["expired"], false);
    let album = list_links(&db, "Private", None).unwrap();
    assert_eq!(album["shareLinks"].as_array().unwrap().len(), 1);
    assert_eq!(album["shareLinks"][0]["id"], wide["id"]);
    db.execute(
        "UPDATE image_metadata SET album = 'Elsewhere' WHERE filename = 'clip.mp4'",
        [],
    )
    .unwrap();
    assert_eq!(
        validation(&db, key).unwrap_err().status,
        StatusCode::NOT_FOUND
    );
    assert!(validation(&db, wide["secretKey"].as_str().unwrap()).is_ok());
}

#[test]
fn malformed_expiry_fails_closed_and_revoke_ids_are_exact() {
    let mut db = database();
    let link = create_link(&mut db, &json!({"album":"Private"})).unwrap();
    let key = link["secretKey"].as_str().unwrap();
    db.execute("UPDATE share_links SET expires_at = 'invalid'", [])
        .unwrap();
    assert_eq!(validation(&db, key).unwrap_err().status, StatusCode::GONE);
    assert_eq!(
        list_links(&db, "Private", None).unwrap()["shareLinks"][0]["expired"],
        true
    );
    for id in ["01", "1suffix", "0", "-1", "+1", "9007199254740992"] {
        assert_eq!(
            revoke_link(&db, id).unwrap_err().status,
            StatusCode::BAD_REQUEST
        );
    }
    assert_eq!(revoke_link(&db, "1").unwrap(), 1);
    assert_eq!(
        revoke_link(&db, "1").unwrap_err().status,
        StatusCode::NOT_FOUND
    );
    assert_eq!(
        validation(&db, key).unwrap_err().status,
        StatusCode::NOT_FOUND
    );
}

async fn request(router: &Router, method: &str, path: &str, body: Value) -> Response {
    let request = Request::builder()
        .method(method)
        .uri(path)
        .header(CONTENT_TYPE, "application/json")
        .body(Body::from(body.to_string()))
        .unwrap();
    let response = router.clone().oneshot(request).await.unwrap();
    assert_eq!(response.headers()[CACHE_CONTROL], "private, no-store");
    response
}

async fn payload(response: Response) -> Value {
    serde_json::from_slice(&to_bytes(response.into_body(), 100_000).await.unwrap()).unwrap()
}

#[tokio::test]
async fn viewer_can_neither_issue_list_nor_revoke_tokens() {
    let tmp = tempfile::tempdir().unwrap();
    let app = App::new(tmp.path().to_owned(), tmp.path().join("data")).unwrap();
    let mut db = app.db().unwrap();
    seed(&db);
    let token = create_link(&mut db, &json!({"album":"Private"})).unwrap();
    let mut session = Session::anonymous(app.clone());
    session.user = Some(crate::User {
        id: 10,
        email: "viewer@example.org".into(),
        name: None,
        role: "viewer".into(),
        profile: json!({}),
    });
    let viewer = routes().layer(Extension(session)).with_state(app);
    for (method, path) in [
        ("POST", "/api/share-links/create"),
        ("GET", "/api/share-links/album/Private"),
        ("DELETE", "/api/share-links/1"),
        ("DELETE", "/api/share-links/album/Private"),
    ] {
        assert_eq!(
            request(&viewer, method, path, json!({"album":"Private"}))
                .await
                .status(),
            StatusCode::FORBIDDEN
        );
    }
    assert!(validation(&db, token["secretKey"].as_str().unwrap()).is_ok());
    assert_eq!(
        list_links(&db, "Private", None).unwrap()["shareLinks"]
            .as_array()
            .unwrap()
            .len(),
        1
    );
}

#[tokio::test]
async fn shared_preview_is_scoped_and_revocable_even_when_another_photo_has_the_same_stem() {
    let tmp = tempfile::tempdir().unwrap();
    let data = tmp.path().join("data");
    fs::create_dir(&data).unwrap();
    let app = App::new(tmp.path().to_owned(), data.clone()).unwrap();
    let db = app.db().unwrap();
    seed(&db);
    let thumbnails = data.join("optimized/thumbnail/Private");
    fs::create_dir_all(&thumbnails).unwrap();
    for (name, color) in [("clip.jpg", [250, 240, 5]), ("private.jpg", [10, 20, 220])] {
        RgbImage::from_pixel(80, 40, Rgb(color))
            .save(thumbnails.join(name))
            .unwrap();
    }

    let anonymous = Session::anonymous(app.clone());
    let mut manager = anonymous.clone();
    manager.user = Some(crate::User {
        id: 1,
        email: "test@example.org".into(),
        name: None,
        role: "manager".into(),
        profile: json!({}),
    });
    let guest = routes().layer(Extension(anonymous)).with_state(app.clone());
    let staff = routes().layer(Extension(manager)).with_state(app);
    let create = "/api/share-links/create";
    let body = json!({"album":"Private","videoFilename":"clip.mp4"});
    assert_eq!(
        request(&guest, "POST", create, body.clone()).await.status(),
        StatusCode::UNAUTHORIZED
    );
    let response = request(&staff, "POST", create, body).await;
    assert_eq!(response.status(), StatusCode::OK);
    let created = payload(response).await;
    let key = created["shareLink"]["secretKey"].as_str().unwrap();
    let shared = format!("/api/preview-grid/shared/{key}");
    let album = format!("/api/preview-grid/album/Private?key={key}");
    assert_eq!(
        request(&guest, "GET", &album, Value::Null).await.status(),
        StatusCode::FORBIDDEN
    );
    let image = request(&guest, "GET", &shared, Value::Null).await;
    assert_eq!(image.status(), StatusCode::OK);
    assert_eq!(image.headers()[CONTENT_TYPE], "image/jpeg");
    let bytes = to_bytes(image.into_body(), 5_000_000).await.unwrap();
    let preview = image::load_from_memory(&bytes).unwrap().into_rgb8();
    assert_eq!(preview.dimensions(), (1200, 630));
    for x in [100, 1000] {
        let [r, g, b] = preview.get_pixel(x, 100).0;
        assert!(r > 200 && g > 200 && b < 20);
    }
    db.execute(
        "INSERT INTO image_metadata(album,filename) VALUES ('Private','CLIP.jpg')",
        [],
    )
    .unwrap();
    assert_eq!(
        request(&guest, "GET", &shared, Value::Null).await.status(),
        StatusCode::NOT_FOUND
    );
    db.execute(
        "UPDATE share_links SET expires_at='2000-01-01T00:00:00Z'",
        [],
    )
    .unwrap();
    let path = format!("/api/share-links/validate/{key}");
    let response = request(&guest, "GET", &path, Value::Null).await;
    assert_eq!(response.status(), StatusCode::GONE);
    let value = payload(response).await;
    assert_eq!(value["valid"], false);
    assert_eq!(value["expired"], true);
    assert_eq!(
        request(&guest, "GET", &shared, Value::Null).await.status(),
        StatusCode::GONE
    );
    let response = request(
        &staff,
        "DELETE",
        "/api/share-links/album/Private",
        Value::Null,
    )
    .await;
    assert_eq!(payload(response).await["deletedCount"], 1);
    assert_eq!(
        request(&guest, "GET", &shared, Value::Null).await.status(),
        StatusCode::NOT_FOUND
    );
}
