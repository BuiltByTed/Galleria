use super::*;
use axum::body::{Body, to_bytes};
use std::fs;
use tempfile::{TempDir, tempdir};

const TEMPLATE: &str = r#"<!doctype html>
<html lang="en"><head><title>Galleria</title>
<script>
  // Set title immediately to avoid flash of placeholder text
  if (document.title === 'Galleria') {}
</script>
<meta name="description" content="Photography portfolio by __RUNTIME_SITE_NAME__." />
<meta name="robots" content="index, follow" />
<meta property="og:title" content="__RUNTIME_SITE_NAME__ - Galleria" />
<meta property="og:image" content="__RUNTIME_SITE_URL____RUNTIME_AVATAR_PATH__" />
<link rel="canonical" href="__RUNTIME_SITE_URL__/" />
<link rel="preconnect" href="%VITE_API_URL_FULL%" />
<link rel="dns-prefetch" href="%VITE_API_URL_FULL%" />
<script type="module" src="/assets/main.js"></script>
</head><body></body></html>"#;

fn fixture() -> (TempDir, App, Router) {
    let root = tempdir().unwrap();
    let data = root.path().join("data");
    let dist = root.path().join("frontend/dist");
    fs::create_dir_all(dist.join("assets")).unwrap();
    fs::create_dir_all(dist.join("albums-data")).unwrap();
    fs::create_dir_all(root.path().join("config/icons")).unwrap();
    fs::create_dir_all(&data).unwrap();
    fs::write(dist.join("index.html"), TEMPLATE).unwrap();
    fs::write(dist.join("assets/main.js"), "true;").unwrap();
    fs::write(dist.join("sw.js"), "/* worker */").unwrap();
    fs::write(dist.join("albums-data/homepage.json"), "stale data").unwrap();
    fs::write(dist.join("homepage-prerendered.html"), "stale data").unwrap();
    fs::write(root.path().join("config/icons/icon-192.png"), "default").unwrap();
    let config = json!({
        "environment": {
            "frontend": {"siteUrl":"https://photos.example.org", "apiUrl":"https://api.example.org"},
            "auth": {"sessionSecret":"secret-for-rendering-tests-only-1234567890"},
            "backend": {}, "security": {}
        },
        "branding": {
            "siteName":"Sky $& </script><script>bad</script>", "language":"fr",
            "customCSS":"html { --example: blue; }", "shuffleHomepage":false,
            "headerTheme":"custom", "headerBlur":9, "headerOpacity":0,
            "headerBackgroundColor":"#ee55dd", "gridColumns900":4,
            "secret":"private-key"
        },
        "analytics": {"openobserve":{"enabled":true, "password":"private-key"}},
        "externalLinks":[{"title":"Blog", "url":"/blog"}]
    });
    fs::write(data.join("config.json"), config.to_string()).unwrap();
    let app = App::new(root.path().to_owned(), data).unwrap();
    let web = routes()
        .with_state(app.clone())
        .layer(Extension(RequestInfo {
            ip: "127.0.0.1".into(),
            origin: "https://photos.example.org".into(),
            secure: true,
        }));
    (root, app, web)
}

async fn fetch(web: &Router, path: &str) -> (StatusCode, axum::http::HeaderMap, String) {
    let request = Request::builder().uri(path).body(Body::empty()).unwrap();
    let response = web.clone().oneshot(request).await.unwrap();
    let (parts, body) = response.into_parts();
    let body = String::from_utf8(to_bytes(body, 1024 * 1024).await.unwrap().to_vec()).unwrap();
    (parts.status, parts.headers, body)
}

#[tokio::test]
async fn runtime_injection_is_scoped_escaped_and_nonce_bound() {
    let (_dir, app, web) = fixture();
    let mut nonces = std::collections::HashSet::new();
    for path in [
        "/",
        "/index.html",
        "/invite/token",
        "/reset-password/token",
        "/admin/settings",
        "/shared/bad",
    ] {
        let (status, headers, html) = fetch(&web, path).await;
        assert_eq!(status, StatusCode::OK);
        assert_eq!(headers[header::CACHE_CONTROL], PRIVATE);
        let csp = headers[header::CONTENT_SECURITY_POLICY].to_str().unwrap();
        let nonce = csp
            .split("'nonce-")
            .nth(1)
            .unwrap()
            .split('\'')
            .next()
            .unwrap();
        assert!(nonces.insert(nonce.to_string()));
        assert!(html.contains(&format!("<script nonce=\"{nonce}\">")));
        assert!(!html.contains("<script>"));
        assert!(!html.contains("%VITE_API_URL_FULL%"));
        for hint in ["preconnect", "dns-prefetch"] {
            assert!(html.contains(&format!(
                r#"<link rel="{hint}" href="{}" />"#,
                app.api_url()
            )));
        }
        assert!(html.contains(r##""secondaryColor":"#3b82f6""##));
        assert!(html.contains(r#""headerBlur":9"#));
        assert!(html.contains(r#""headerOpacity":0"#));
        assert!(html.contains(r#""gridColumns900":4"#));
        assert!(html.contains("Sky $&amp; &lt;/script&gt;"));
        assert!(html.contains("window.__GALLERIA_ANALYTICS_ENABLED__ = true;"));
        assert!(html.contains("<html lang=\"fr\">"));
        assert!(html.contains("\\u003c/script>"));
        assert!(!html.contains("private-key"));
        assert!(!html.contains("<script>bad"));
        assert!(!html.contains("__RUNTIME_SITE_URL__"));
        if path == "/" {
            assert!(html.contains("<style id=\"custom-css\">"));
            assert!(
                html.contains(
                    r#""externalLinks":{"externalLinks":[{"title":"Blog","url":"/blog"}]}"#
                )
            );
            assert!(html.contains("Photography portfolio by Sky $&amp;"));
        } else if path != "/index.html" {
            assert_eq!(headers[header::REFERRER_POLICY], "no-referrer");
            assert_eq!(headers["x-robots-tag"], "noindex, nofollow");
            assert!(!html.contains("<style id=\"custom-css\">"));
        }
    }
}

#[tokio::test]
async fn public_data_follows_live_visibility_and_video_scope() {
    let (_dir, app, web) = fixture();
    let db = app.db().unwrap();
    db.execute_batch(
        "
        INSERT INTO albums(name,published,show_on_homepage) VALUES ('At sea',1,1), ('Outtakes',0,1);
        INSERT INTO image_metadata(album,filename,title,media_type) VALUES
            ('At sea','boat.jpg','Light & water','photo'),
            ('Outtakes','trip.mp4','Only this video','video'),
            ('Outtakes','extra.jpg','Private still','photo');",
    )
    .unwrap();
    let key = "a".repeat(64);
    db.execute(
        "INSERT INTO share_links(album,secret_key,video_id)
        SELECT album, ?1, id FROM image_metadata WHERE filename='trip.mp4'",
        [&key],
    )
    .unwrap();
    let preview = fetch(&web, "/album/At%20sea?photo=boat.jpg").await.2;
    assert!(preview.contains("Light &amp; water - At sea"));
    assert!(preview.contains("/optimized/thumbnail/At%20sea/boat.jpg"));
    let album = fetch(&web, "/album/At%20sea").await.2;
    assert!(album.contains(r#"<meta property="og:title" content="At sea - Album" />"#));
    let home = fetch(&web, "/").await.2;
    assert!(home.contains(r#"<meta property="og:image:alt" content="Photography by Sky $&amp;"#));
    assert!(home.contains(r#"["boat.jpg","Light & water","At sea",0,null,1]"#));
    let shared = fetch(&web, &format!("/shared/{key}")).await.2;
    assert!(shared.contains("Only this video"));
    assert!(!shared.contains("Outtakes"));
    assert!(!shared.contains("Private still"));
    for path in ["/", "/albums-data/homepage.json"] {
        let text = fetch(&web, path).await.2;
        assert!(text.contains("boat.jpg"));
        assert!(!text.contains("Outtakes"));
        assert!(!text.contains("stale data"));
    }
    db.execute_batch("UPDATE albums SET published=0; DELETE FROM share_links;")
        .unwrap();
    for path in [
        "/",
        "/albums-data/homepage.json",
        "/album/At%20sea?photo=boat.jpg",
        &format!("/shared/{key}"),
    ] {
        let text = fetch(&web, path).await.2;
        assert!(!text.contains("boat.jpg"));
        assert!(!text.contains("Only this video"));
    }
}

#[tokio::test]
async fn static_files_are_allowlisted_without_spa_fallthrough() {
    let (_dir, app, web) = fixture();
    assert_eq!(fetch(&web, "/assets/main.js").await.2, "true;");
    let (_, headers, worker) = fetch(&web, "/sw.js").await;
    assert_eq!(worker, "/* worker */");
    assert_eq!(headers[header::CACHE_CONTROL], "no-cache");
    assert!(
        headers[header::CONTENT_SECURITY_POLICY]
            .to_str()
            .unwrap()
            .contains("connect-src 'self'")
    );
    assert_eq!(fetch(&web, "/icon-192.png?v=2").await.2, "default");
    let manifest: Value = serde_json::from_str(&fetch(&web, "/manifest.json").await.2).unwrap();
    assert_eq!(manifest["icons"][1]["src"], "/icon-512.png");
    fs::create_dir_all(app.data.join("icons")).unwrap();
    fs::write(app.data.join("icons/icon-192.png"), "upload").unwrap();
    assert_eq!(fetch(&web, "/icon-192.png").await.2, "upload");
    assert!(fetch(&web, "/health").await.2.contains("\"status\":\"ok\""));
    #[cfg(unix)]
    {
        std::os::unix::fs::symlink(
            app.data.join("config.json"),
            app.root.join("frontend/dist/assets/link"),
        )
        .unwrap();
        assert_eq!(fetch(&web, "/assets/link").await.0, StatusCode::NOT_FOUND);
    }
    for path in [
        "/api/missing",
        "/photos/secret",
        "/optimized/file",
        "/videos/missing",
        "/notifications/missing",
        "/stats.html",
        "/homepage-prerendered.html",
        "/albums-data/private.json",
        "/assets/missing.js",
        "/assets/%2e%2e/config.json",
        "/assets/%2F",
        "/assets/.hidden",
        "/%61pi/missing",
    ] {
        assert_eq!(fetch(&web, path).await.0, StatusCode::NOT_FOUND, "{path}");
    }
}

#[tokio::test]
async fn fresh_install_routes_preserve_worker_and_document_policies() {
    let (root, _, _) = fixture();
    let app = App::new(root.path().to_owned(), root.path().join("fresh")).unwrap();
    let service = crate::router(app);
    let (status, headers, html) = fetch(&service, "/").await;
    assert_eq!(status, StatusCode::OK);
    assert!(!html.contains("window.__INITIAL_DATA__"));
    assert_eq!(headers[header::CACHE_CONTROL], PRIVATE);
    assert!(
        headers[header::CONTENT_SECURITY_POLICY]
            .to_str()
            .unwrap()
            .contains("'nonce-")
    );
    let (status, headers, _) = fetch(&service, "/invite/abc/").await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(headers[header::REFERRER_POLICY], "no-referrer");
    let (_, headers, _) = fetch(&service, "/sw.js").await;
    assert!(
        headers[header::CONTENT_SECURITY_POLICY]
            .to_str()
            .unwrap()
            .contains("connect-src 'self'")
    );
    let (status, _, _) = fetch(&service, "/api/not-a-route").await;
    assert_eq!(status, StatusCode::NOT_FOUND);
    let head = Request::builder()
        .method("HEAD")
        .uri("/assets/main.js")
        .body(Body::empty())
        .unwrap();
    let response = service.oneshot(head).await.unwrap();
    assert_eq!(response.status(), StatusCode::OK);
    assert_eq!(response.headers()[header::CONTENT_LENGTH], "5");
    assert!(
        to_bytes(response.into_body(), 1024)
            .await
            .unwrap()
            .is_empty()
    );
}

#[test]
fn split_origin_policy_rejects_extra_directives() {
    let origin = "https://photos.test";
    let policy = html::csp("https://api.test:8443", origin, "test").unwrap();
    assert!(
        policy
            .to_str()
            .unwrap()
            .contains("connect-src 'self' https://api.test:8443;")
    );
    assert!(html::csp("https://api.test; script-src *", origin, "test").is_err());
    let worker = html::worker_csp("https://api.test:8443", origin).unwrap();
    assert!(
        worker
            .to_str()
            .unwrap()
            .contains("connect-src 'self' https://api.test:8443;")
    );
    assert!(html::worker_csp("https://api.test; script-src *", origin).is_err());
}
