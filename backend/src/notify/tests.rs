use super::*;
use crate::User;
use axum::{
    body::{Body, to_bytes},
    http::Request,
};
use std::{fs, path::PathBuf};
use tempfile::TempDir;
use tower::ServiceExt;
use web_push_native::{
    decrypt,
    jwt_simple::prelude::{NoCustomClaims, VerificationOptions},
    p256::SecretKey,
};

// All tests are offline. Even the crypto test validates the outgoing HTTP
// message using a throwaway browser keypair without contacting a push provider.
const ENDPOINT: &str = "https://fcm.googleapis.com/fcm/send/test";

fn device() -> Device {
    let public = public_key(&ES256KeyPair::generate());
    Device::new(ENDPOINT, &public, &B64.encode([8; 16])).unwrap()
}

fn fixture() -> (TempDir, App) {
    let dir = tempfile::tempdir().unwrap();
    let root = PathBuf::from(env!("CARGO_MANIFEST_DIR"))
        .parent()
        .unwrap()
        .to_owned();
    let mut config: Value =
        serde_json::from_slice(&fs::read(root.join("config/config.defaults.json")).unwrap())
            .unwrap();
    config["environment"]["auth"]["sessionSecret"] = crate::random_hex(32).into();
    config["notificationPreferences"] =
        json!({"userInvited": false, "obsolete": true, "albumCreated": "bad"});
    config["pushNotifications"] = json!({});
    fs::write(dir.path().join("config.json"), config.to_string()).unwrap();
    let app = App::new(root, dir.path().to_owned()).unwrap();
    app.db().unwrap().execute_batch(
        "INSERT INTO users(id,email,role) VALUES (1, 'admin@example.com', 'admin'), (2, 'manager@example.com', 'manager'), (3, 'viewer@example.com', 'viewer')"
    ).unwrap();
    (dir, app)
}

async fn request(
    app: &App,
    user: i64,
    method: &str,
    path: &str,
    body: Value,
) -> (StatusCode, Value) {
    let mut session = Session::anonymous(app.clone());
    if user > 0 {
        let role = match user {
            1 => "admin",
            2 => "manager",
            _ => "viewer",
        };
        session.user = Some(User {
            id: user,
            email: format!("{role}@example.com"),
            name: None,
            role: role.into(),
            profile: json!({}),
        });
    }
    let result = routes()
        .layer(Extension(session))
        .with_state(app.clone())
        .oneshot(
            Request::builder()
                .method(method)
                .uri(path)
                .header("Content-Type", "application/json")
                .body(Body::from(body.to_string()))
                .unwrap(),
        )
        .await
        .unwrap();
    let status = result.status();
    let bytes = to_bytes(result.into_body(), 64 * 1024).await.unwrap();
    (status, serde_json::from_slice(&bytes).unwrap())
}

#[test]
fn encrypted_body_round_trips_and_vapid_binds_the_provider() {
    let client = ES256KeyPair::generate();
    let secret = SecretKey::from_slice(&client.to_bytes()).unwrap();
    let auth = [42; 16];
    let device = Device::new(ENDPOINT, &public_key(&client), &B64.encode(auth)).unwrap();
    let vapid = Vapid {
        key: ES256KeyPair::generate(),
        subject: "mailto:contact@example.com",
    };
    let payload = delivery::encode(json!({"title":"Album", "body": "📷".repeat(3000)})).unwrap();
    assert!(payload.len() <= 3993);
    assert!(
        serde_json::from_slice::<Value>(&payload).unwrap()["body"]
            .as_str()
            .unwrap()
            .ends_with('…')
    );
    let request = device.request(&vapid, &payload).unwrap();
    assert_eq!(request.method(), "POST");
    assert_eq!(request.headers()["ttl"], "2419200");
    assert_eq!(request.headers()["content-encoding"], "aes128gcm");
    assert!(request.body().len() <= 4096);
    let header = &request.headers()["authorization"];
    assert!(header.is_sensitive());
    let (token, key) = header
        .to_str()
        .unwrap()
        .strip_prefix("vapid t=")
        .unwrap()
        .split_once(", k=")
        .unwrap();
    assert_eq!(key, public_key(&vapid.key));
    let options = VerificationOptions {
        allowed_audiences: Some(["https://fcm.googleapis.com".to_owned()].into()),
        ..Default::default()
    };
    let claims = vapid
        .key
        .public_key()
        .verify_token::<NoCustomClaims>(token, Some(options))
        .unwrap();
    assert_eq!(claims.subject.as_deref(), Some(vapid.subject));
    assert_eq!(
        decrypt(request.into_body(), &secret, &auth).unwrap(),
        payload
    );
}

#[test]
fn provider_and_contact_validation_is_strict() {
    let d = device();
    for path in [
        "http://fcm.googleapis.com/push",
        "https://example.org/push",
        "https://fcm.googleapis.com.example.org/push",
        "https://fakepush.apple.com/push",
        "https://user@fcm.googleapis.com/push",
        "https://fcm.googleapis.com:8443/push",
        "https://fcm.googleapis.com/push#data",
    ] {
        assert!(Device::new(path, &d.p256dh, &d.auth).is_none());
    }
    for path in [
        "https://updates.push.services.mozilla.com/wpush/v2/key",
        "https://web.push.apple.com/test",
        "https://wns.notify.windows.com/test",
    ] {
        assert!(Device::new(path, &d.p256dh, &d.auth).is_some());
    }
    assert!(Device::new(ENDPOINT, &d.p256dh, "invalid").is_none());
    assert!(Device::new(ENDPOINT, &B64.encode([0; 65]), &d.auth).is_none());
    assert!(valid_subject("mailto:admin@example.org"));
    assert!(valid_subject("https://example.org/contact"));
    assert!(!valid_subject("mailto:username"));
    assert!(!valid_subject(
        "mailto:admin@example.org?cc=other@example.org"
    ));
    assert!(!valid_subject("https://user:pass@example.org"));
    let key = ES256KeyPair::generate();
    let private = B64.encode(key.to_bytes());
    assert!(valid_vapid_pair(&private, &public_key(&key)));
    assert!(!valid_vapid_pair(&private, &d.p256dh));
    assert!(!valid_vapid_pair("********", &public_key(&key)));
}

#[tokio::test]
async fn rotation_requires_admin_preserves_secrecy_and_rejects_stale_tabs() {
    let (_dir, app) = fixture();
    let path = "/notifications/generate-keys";
    let initial = json!({"expectedPublicKey": ""});
    assert_eq!(
        request(&app, 0, "POST", path, initial.clone()).await.0,
        StatusCode::UNAUTHORIZED
    );
    assert_eq!(
        request(&app, 2, "POST", path, initial.clone()).await.0,
        StatusCode::FORBIDDEN
    );
    let (status, response) = request(&app, 1, "POST", path, initial.clone()).await;
    assert_eq!(status, StatusCode::OK);
    let saved = app.raw_config();
    assert!(valid_vapid(&saved));
    assert_eq!(
        response["publicKey"],
        saved["pushNotifications"]["vapidPublicKey"]
    );
    assert_eq!(response["privateKey"], "********");
    assert!(
        !response.to_string().contains(
            saved["pushNotifications"]["vapidPrivateKey"]
                .as_str()
                .unwrap()
        )
    );
    let (status, config) = request(
        &app,
        2,
        "GET",
        "/api/push-notifications/config",
        Value::Null,
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(
        config,
        json!({"enabled":true, "vapidPublicKey":response["publicKey"]})
    );
    let d = device();
    save_subscription(&app.db().unwrap(), 2, &d, "browser").unwrap();
    assert_eq!(
        request(&app, 1, "POST", path, initial).await.0,
        StatusCode::CONFLICT
    );
    assert_eq!(app.raw_config(), saved);
    let (status, rotated) = request(
        &app,
        1,
        "POST",
        path,
        json!({"expectedPublicKey":response["publicKey"]}),
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    assert_ne!(rotated["publicKey"], response["publicKey"]);
    assert_eq!(rotated["clearedSubscriptions"], 1);
    assert_eq!(
        request(&app, 2, "POST", "/notifications/test", json!({}))
            .await
            .0,
        StatusCode::CONFLICT
    );
}

#[tokio::test]
async fn subscription_refresh_and_removal_are_owner_scoped() {
    let (_dir, app) = fixture();
    let _ = rotate(&app, "admin@example.org", None).await.unwrap();
    let d = device();
    let path = "/notifications/subscribe";
    let data =
        json!({"subscription":{"endpoint":ENDPOINT, "keys":{"auth":d.auth, "p256dh":d.p256dh}}});
    for (id, status) in [
        (3, StatusCode::FORBIDDEN),
        (2, StatusCode::OK),
        (1, StatusCode::CONFLICT),
    ] {
        assert_eq!(
            request(&app, id, "POST", path, data.clone()).await.0,
            status
        );
    }
    assert_eq!(
        request(&app, 2, "GET", "/notifications/subscriptions", Value::Null)
            .await
            .1,
        json!({"success":true, "subscriptions":[ENDPOINT]})
    );
    assert_eq!(
        request(
            &app,
            1,
            "POST",
            "/notifications/unsubscribe",
            json!({"endpoint": ENDPOINT})
        )
        .await
        .0,
        StatusCode::NOT_FOUND
    );
    let db = app.db().unwrap();
    let refreshed = device();
    save_subscription(&db, 2, &refreshed, "browser").unwrap();
    assert!(!delivery::record(&db, &d, Some(StatusCode::GONE)).unwrap());
    assert_eq!(
        subscriptions(&db, Some(2), false).unwrap()[0].p256dh,
        refreshed.p256dh
    );
    assert!(subscriptions(&db, None, true).unwrap().is_empty());
    assert!(subscriptions(&db, Some(2), true).unwrap().is_empty());
    db.execute("UPDATE users SET is_active=0 WHERE id=2", [])
        .unwrap();
    assert!(subscriptions(&db, Some(2), false).unwrap().is_empty());
    remove_subscription(&db, 2, ENDPOINT).unwrap();
}

#[tokio::test]
async fn stale_devices_and_permanent_failures_are_pruned() {
    let (_dir, app) = fixture();
    let d = device();
    let db = app.db().unwrap();
    save_subscription(&db, 1, &d, "browser").unwrap();
    let age = || {
        db.execute(
            "UPDATE push_subscriptions SET last_used_at=datetime('now','-92 days')",
            [],
        )
        .unwrap()
    };
    age();
    assert!(delivery::record(&db, &d, Some(StatusCode::CREATED)).unwrap());
    cleanup(&app).unwrap();
    assert!(!delivery::record(&db, &d, Some(StatusCode::UNAUTHORIZED)).unwrap());
    assert_eq!(subscriptions(&db, None, true).unwrap().len(), 1);
    assert!(!delivery::record(&db, &d, Some(StatusCode::NOT_FOUND)).unwrap());
    assert!(subscriptions(&db, None, true).unwrap().is_empty());
    save_subscription(&db, 1, &d, "browser").unwrap();
    age();
    cleanup(&app).unwrap();
    assert!(subscriptions(&db, None, true).unwrap().is_empty());
}

#[tokio::test]
async fn preference_updates_preserve_other_opt_outs_and_translations_resolve() {
    let (_dir, app) = fixture();
    let path = "/api/notification-preferences";
    let original = app.raw_config();
    assert_eq!(
        request(&app, 2, "GET", path, Value::Null).await.0,
        StatusCode::FORBIDDEN
    );
    let (_, current) = request(&app, 1, "GET", path, Value::Null).await;
    assert_eq!(current["preferences"]["albumCreated"], true);
    assert_eq!(current["preferences"].as_object().unwrap().len(), 34);
    assert!(current["preferences"].get("obsolete").is_none());
    assert_eq!(current["categories"].as_array().unwrap().len(), 3);
    for prefs in [
        json!([]),
        json!({"unknown":true}),
        json!({"userInvited":"false"}),
    ] {
        assert_eq!(
            request(&app, 1, "PUT", path, json!({"preferences":prefs}))
                .await
                .0,
            StatusCode::BAD_REQUEST
        );
    }
    assert_eq!(app.raw_config(), original);
    let (_, saved) = request(
        &app,
        1,
        "PUT",
        path,
        json!({"preferences":{"photoDownloaded":true}}),
    )
    .await;
    assert_eq!(saved["preferences"]["photoDownloaded"], true);
    assert_eq!(saved["preferences"]["userInvited"], false);
    let (_, reset) = request(
        &app,
        1,
        "POST",
        "/api/notification-preferences/reset",
        json!({}),
    )
    .await;
    assert_eq!(reset["preferences"]["userInvited"], true);
    assert_eq!(reset["preferences"]["photoDownloaded"], false);
    for key in reset["preferences"].as_object().unwrap().keys() {
        let message = delivery::message(&app, key, &json!({}));
        for field in ["title", "body"] {
            assert!(
                !message[field]
                    .as_str()
                    .unwrap()
                    .starts_with("notifications.backend."),
                "{key} {field}"
            );
        }
    }
    let message = delivery::message(
        &app,
        "photoDownloaded",
        &json!({"albumName":"Album","filename":"file.jpg","extra":"secret"}),
    );
    assert_eq!(
        message["data"],
        json!({"type":"photo-download","album":"Album","filename":"file.jpg"})
    );
    assert!(!message.to_string().contains("secret"));
}
