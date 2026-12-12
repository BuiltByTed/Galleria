use super::*;
use crate::{Session, User};
use axum::{
    body::{Body, to_bytes},
    http::{Request, Uri},
};
use std::path::Path;
use tokio::{net::TcpListener, sync::mpsc};
use tower::ServiceExt;

fn settings(base: &str) -> Value {
    json!({
        "endpoint": format!("{base}/api"), "organization": "team", "stream": "gallery",
        "enabled": true, "username": "site", "password": "test"
    })
}

#[test]
fn validates_stream_endpoints_and_authentication() {
    let mut config = settings("https://logs.example");
    let connection = OpenObserve::new(&config).unwrap();
    assert_eq!(connection.base.as_str(), "https://logs.example/api/team");
    assert!(connection.authorization.is_sensitive());
    assert_eq!(connection.authorization, "Basic c2l0ZTp0ZXN0");
    config["password"] = json!("");
    assert!(!valid_openobserve(&config));
    config["serviceToken"] = json!("test");
    assert_eq!(
        OpenObserve::new(&config).unwrap().authorization,
        "Bearer test"
    );
    config["stream"] = json!("bad\"stream");
    assert!(!valid_openobserve(&config));
    config["stream"] = json!("gallery");
    for bad in [
        "file:///var/log",
        "https://user:password@example.org",
        "https://example.org/?q=x",
    ] {
        config["endpoint"] = json!(bad);
        assert!(!valid_openobserve(&config));
    }
}

#[tokio::test]
async fn delivery_and_admin_queries_use_the_configured_local_service() {
    let (tx, mut rx) = mpsc::unbounded_channel();
    let mock = Router::new().fallback(post(move |uri: Uri, text: String| async move {
        tx.send((uri.path().to_owned(), text.clone())).unwrap();
        if text.contains("GROUP BY hour_local") {
            return Json(json!({"hits":[{"hour_local":"2026-11-02T02:15:00", "pageviews":8}]}));
        }
        Json(json!({"hits":[]}))
    }));
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let base = format!("http://{}", listener.local_addr().unwrap());
    let server = tokio::spawn(async move { axum::serve(listener, mock).await.unwrap() });
    let dir = tempfile::tempdir().unwrap();
    let root = Path::new(env!("CARGO_MANIFEST_DIR")).parent().unwrap();
    let app = App::new(root.to_owned(), dir.path().to_owned()).unwrap();
    let mut config = app.raw_config();
    config["analytics"]["openobserve"] = settings(&base);
    config["environment"]["auth"]["sessionSecret"] = json!("a".repeat(64));
    {
        let _guard = app.config_lock.lock().await;
        app.save_config(&config).unwrap();
    }
    let service = routes()
        .layer(Extension(RequestInfo {
            ip: "::ffff:192.0.2.1".into(),
            origin: "https://site.test".into(),
            secure: true,
        }))
        .with_state(app.clone());
    let track = |body: Value| {
        Request::post("/api/analytics/track")
            .header(header::ORIGIN, "https://site.test")
            .header(header::CONTENT_TYPE, "application/json")
            .body(Body::from(body.to_string()))
            .unwrap()
    };
    let event =
        json!({"event_type":"pageview", "client_ip":"private", "page_path":"/invite/private"});
    let mut missing = track(event.clone());
    missing.headers_mut().remove(header::ORIGIN);
    assert_eq!(
        service.clone().oneshot(missing).await.unwrap().status(),
        403
    );
    let too_many = track(json!(vec![event.clone(); 21]));
    assert_eq!(
        service.clone().oneshot(too_many).await.unwrap().status(),
        400
    );
    assert_eq!(
        service
            .clone()
            .oneshot(track(event))
            .await
            .unwrap()
            .status(),
        200
    );
    let (path, body) = rx.try_recv().unwrap();
    assert_eq!(path, "/api/team/gallery/_multi");
    assert!(!body.contains("private"));
    assert_eq!(
        serde_json::from_str::<Value>(&body).unwrap()["client_ip"],
        "192.0.2.1"
    );

    let mut session = Session::anonymous(app.clone());
    let query = |path: &str, session: Session| {
        Request::get(path)
            .extension(session)
            .body(Body::empty())
            .unwrap()
    };
    let stats = "/api/metrics/stats?days=7";
    assert_eq!(
        service
            .clone()
            .oneshot(query(stats, session.clone()))
            .await
            .unwrap()
            .status(),
        401
    );
    session.user = Some(User {
        id: 1,
        role: "viewer".into(),
        email: "user@example.test".into(),
        name: None,
        profile: Value::Null,
    });
    assert_eq!(
        service
            .clone()
            .oneshot(query(stats, session.clone()))
            .await
            .unwrap()
            .status(),
        403
    );
    session.user.as_mut().unwrap().role = "admin".into();
    let bad = query("/api/metrics/stats?days=0", session.clone());
    assert_eq!(service.clone().oneshot(bad).await.unwrap().status(), 400);
    let hourly = query(
        "/api/metrics/pageviews-by-hour?timezoneOffset=5.75",
        session.clone(),
    );
    let response = service.clone().oneshot(hourly).await.unwrap();
    assert_eq!(response.status(), 200);
    assert_eq!(
        response.headers()[header::CACHE_CONTROL],
        "private, no-store"
    );
    let bytes = to_bytes(response.into_body(), 1024).await.unwrap();
    assert_eq!(
        serde_json::from_slice::<Value>(&bytes).unwrap()["hits"][0]["hour_local"],
        "2026-11-02T02:15:00Z"
    );
    let (path, body) = rx.try_recv().unwrap();
    assert_eq!(path, "/api/team/_search");
    assert!(body.contains("+ INTERVAL '345' MINUTE) - INTERVAL '345' MINUTE"));
    assert_eq!(
        service
            .oneshot(query(stats, session))
            .await
            .unwrap()
            .status(),
        200
    );
    for _ in 0..7 {
        let (path, body) = rx.try_recv().unwrap();
        assert_eq!(path, "/api/team/_search");
        let query = serde_json::from_str::<Value>(&body).unwrap();
        assert_eq!(
            query["query"]["end_time"].as_i64().unwrap()
                - query["query"]["start_time"].as_i64().unwrap(),
            7 * 86_400_000_000
        );
    }

    for _ in 0..2 {
        report_installation(&app, "installation_started", &base)
            .await
            .unwrap();
    }
    let (_, body) = rx.try_recv().unwrap();
    let install = serde_json::from_str::<Value>(&body).unwrap();
    assert_eq!(install.as_object().unwrap().len(), 2);
    assert_eq!(install["event_type"], "installation_started");
    assert!(install["timestamp"].is_string());
    assert!(rx.try_recv().is_err());
    server.abort();
}
