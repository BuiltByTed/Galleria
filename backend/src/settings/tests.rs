use super::validation::with_overrides;
use super::*;
use axum::{
    body::{Body, to_bytes},
    http::Request,
};
use base64::{Engine, engine::general_purpose::URL_SAFE_NO_PAD as B64};
use p256::{SecretKey, elliptic_curve::sec1::ToEncodedPoint};
use tower::ServiceExt;

fn existing() -> Value {
    let mut config: Value =
        serde_json::from_str(include_str!("../../../config/config.defaults.json")).unwrap();
    config["environment"]["auth"]["sessionSecret"] = json!("x".repeat(64));
    config["environment"]["auth"]["authorizedEmails"] = json!(["admin@example.org"]);
    config["openai"]["apiKey"] = json!("stored-key");
    config["email"] =
        json!({"smtp":{"host":"smtp.example.org","auth":{"user":"user","pass":"stored-pass"}}});
    config["analytics"]["openobserve"] =
        json!({"endpoint":"https://metrics.example.org/","serviceToken":"stored-token"});
    config
}

fn patch(current: &Value, changes: Value) -> ApiResult<Value> {
    with_overrides(current, &changes, |_| None)
}

#[test]
fn a_masked_round_trip_preserves_credentials_in_nested_objects_and_arrays() {
    let mut current = existing();
    current["extra"] = json!([[{"privateKey":"abc","publicKey":"def","refreshToken":""}]]);
    let mut masked = current.clone();
    mask_secrets(&mut masked);
    assert_eq!(masked["environment"]["auth"]["sessionSecret"], SECRET_MASK);
    assert_eq!(
        masked["analytics"]["openobserve"]["serviceToken"],
        SECRET_MASK
    );
    assert_eq!(masked["email"]["smtp"]["auth"]["pass"], SECRET_MASK);
    assert_eq!(
        masked["extra"][0][0],
        json!({"privateKey":SECRET_MASK,"publicKey":"def","refreshToken":""})
    );
    assert_eq!(patch(&current, masked).unwrap(), current);
}

#[test]
fn partial_edits_preserve_other_settings_and_replace_arrays() {
    let current = existing();
    let updated = patch(&current,json!({
        "environment": {"optimization":{"images":{"thumbnail":{"quality":83}}},"auth":{"authorizedEmails":[]}},
        "openai":{"apiKey":""}, "branding":{"headerBlur":true},
        "analytics":{"openobserve":{"serviceToken":SECRET_MASK}}
    })).unwrap();
    assert_eq!(
        updated["environment"]["optimization"]["images"]["thumbnail"],
        json!({"quality":83,"maxDimension":640})
    );
    assert_eq!(
        updated["environment"]["auth"]["authorizedEmails"],
        json!([])
    );
    assert_eq!(
        updated["environment"]["auth"]["sessionSecret"],
        current["environment"]["auth"]["sessionSecret"]
    );
    assert_eq!(updated["openai"]["apiKey"], "");
    assert_eq!(updated["branding"]["headerBlur"], 10);
    assert_eq!(
        updated["analytics"]["openobserve"]["serviceToken"],
        "stored-token"
    );
    assert_eq!(current, existing());
}

#[test]
fn reject_invalid_settings_before_publication() {
    let current = existing();
    for invalid in [
        json!([]),
        json!(null),
        json!({"environment":null}),
        json!({"openai":{"apiKey":false}}),
        json!({"environment":{"auth":{"sessionSecret":"short"}}}),
        json!({"environment":{"auth":{"google":{"enabled":true}}}}),
        json!({"environment":{"frontend":{"apiUrl":"https://example.org/path"}}}),
        json!({"environment":{"backend":{"allowedOrigins":[""]}}}),
        json!({"environment":{"security":{"rateLimitWindowMs":0}}}),
        json!({"environment":{"optimization":{"concurrency":-1}}}),
        json!({"environment":{"optimization":{"images":{"thumbnail":{"quality":101}}}}}),
        json!({"environment":{"optimization":{"video":{"resolutions":{"360p":{"videoBitrate":"1 k"}}}}}}),
        json!({"environment":{"optimization":{"video":{"resolutions":{"480p":{}}}}}}),
        json!({"branding":{"customCSS":"</style>"}}),
        json!({"branding":{"headerOpacity":2}}),
        json!({"externalLinks":[{"title":"Invalid","url":"file:///example"}]}),
        json!({"environment":{"__proto__":{}}}),
        json!({"email":{"enabled":true}}),
        (0..18).fold(json!({}), |nested, _| json!({"nested":nested})),
    ] {
        assert!(
            patch(&current, invalid.clone()).is_err(),
            "unexpectedly accepted {invalid}"
        );
    }
}

#[test]
fn smtp_activation_accepts_a_complete_server_and_rejects_malformed_hosts() {
    let config = existing();
    let mut changes = json!({"email":{"enabled":true, "smtp":{"secure":false, "port":587}, "from":{"address":"noreply@example.org"}}});
    assert!(patch(&config, changes.clone()).is_ok());
    changes["email"]["smtp"]["host"] = json!("https://example.org/");
    changes["email"]["smtp"]["auth"]["pass"] = json!("replacement");
    assert!(patch(&config, changes).is_err());
}

#[test]
fn reject_masked_credentials_on_a_changed_destination() {
    let current = existing();
    let smtp = json!({"email":{"smtp":{"host":"other.example.org"}}});
    let metrics = json!({"analytics":{"openobserve":{"endpoint":"https://other.example.org/","serviceToken":SECRET_MASK}}});
    assert!(patch(&current, smtp).is_err());
    assert!(patch(&current, metrics).is_err());
    let clear = json!({"analytics":{"openobserve":{"endpoint":"https://other.example.org/","serviceToken":""}}});
    let env = |name: &str| (name == "ANALYTICS_SERVICE_TOKEN").then(|| "in-memory".to_owned());
    assert!(with_overrides(&current, &clear, env).is_err());
    assert!(patch(&current, clear).is_ok());
    let result = patch(
        &current,
        json!({"email":{"smtp":{"host":"other.example.org","auth":{"pass":"replacement"}}}}),
    )
    .unwrap();
    assert_eq!(result["email"]["smtp"]["auth"]["pass"], "replacement");
}

#[test]
fn validate_runtime_credentials_without_persisting_them() {
    let current = existing();
    let env = |name: &str| {
        matches!(name, "ANALYTICS_SERVICE_TOKEN" | "GOOGLE_CLIENT_SECRET")
            .then(|| "in-memory".to_owned())
    };
    let mut changes = json!({
        "analytics":{"openobserve":{"enabled":true,"organization":"team","stream":"site","serviceToken":""}},
        "environment":{"auth":{"google":{"enabled":true,"clientId":"google-client"}}}
    });
    assert!(patch(&current, changes.clone()).is_err());
    let result = with_overrides(&current, &changes, env).unwrap();
    assert_eq!(result["analytics"]["openobserve"]["serviceToken"], "");
    assert_eq!(result["environment"]["auth"]["google"]["clientSecret"], "");
    changes["analytics"]["openobserve"]["stream"] = json!("invalid/stream");
    assert!(with_overrides(&current, &changes, env).is_err());
}

#[test]
fn changed_vapid_keys_and_contact_are_checked_after_unmasking() {
    let secret = SecretKey::from_slice(&[7; 32]).unwrap();
    let public = B64.encode(secret.public_key().to_encoded_point(false).as_bytes());
    let private = B64.encode(secret.to_bytes());
    let updated = patch(&existing(),json!({"pushNotifications":{
        "vapidPublicKey":public,"vapidPrivateKey":private,"vapidSubject":"https://example.org/contact"
    }})).unwrap();
    let change = |push: Value| patch(&updated, json!({"pushNotifications":push}));
    let result = change(json!({"enabled":true,"vapidPrivateKey":SECRET_MASK,"vapidSubject":"mailto:admin@example.org"})).unwrap();
    assert_eq!(result["pushNotifications"]["vapidPrivateKey"], private);
    assert!(change(json!({"vapidPrivateKey":""})).is_err());
    assert!(change(json!({"vapidPrivateKey":B64.encode([8;32])})).is_err());
    assert!(change(json!({"vapidPublicKey":"unknown","vapidPrivateKey":SECRET_MASK})).is_err());
    for invalid in [
        "http://example.org",
        "mailto:",
        "invalid",
        "https://user:pass@example.org",
    ] {
        assert!(change(json!({"vapidSubject":invalid})).is_err());
    }
}

#[test]
fn active_admin_must_retain_at_least_one_sign_in_method() {
    let db = Connection::open_in_memory().unwrap();
    db.execute_batch(
        "CREATE TABLE users(email, password_hash, passkeys, role, status, is_active);
        INSERT INTO users VALUES ('Admin@example.org',NULL,NULL,'admin','active',1),
        ('second@example.org','hash',NULL,'admin','active',0),
        ('manager','hash',NULL,'manager','active',1);",
    )
    .unwrap();
    let empty = json!({});
    assert!(check_admin_access(&db, &empty).is_err());
    let google = json!({"google":{"enabled":true},"authorizedEmails":[" admin@example.org "]});
    check_admin_access(&db, &google).unwrap();
    db.execute("UPDATE users SET passkeys='[{}]' WHERE role='admin'", [])
        .unwrap();
    check_admin_access(&db, &empty).unwrap();
    db.execute(
        "UPDATE users SET passkeys='not-json', password_hash='hash' WHERE role='admin'",
        [],
    )
    .unwrap();
    check_admin_access(&db, &empty).unwrap();
}

#[test]
fn push_messages_omit_values_and_email_tests_accept_only_one_recipient() {
    let events = notifications(
        &json!({}),
        &json!({"openai":{"apiKey":"private"},"analytics":{"endpoint":"url"}}),
        "Admin",
    );
    assert_eq!(
        events,
        vec![(
            "configUpdated",
            json!({"updatedBy":"Admin","settings":"OpenAI, Analytics"})
        )]
    );
    assert!(valid_email("admin@example.org", true));
    for invalid in [
        "",
        "user@local",
        "admin@example.org,a@b.org",
        "admin@example.org\r\nBcc:x@y.org",
    ] {
        assert!(!valid_email(invalid, true));
    }
}

async fn request(
    router: &Router,
    method: &str,
    suffix: &str,
    input: Value,
) -> (StatusCode, String, Value) {
    let req = Request::builder()
        .method(method)
        .uri(format!("/api/config{suffix}"))
        .header(header::CONTENT_TYPE, "application/json")
        .body(Body::from(input.to_string()))
        .unwrap();
    let res = router.clone().oneshot(req).await.unwrap();
    let code = res.status();
    let cache = res
        .headers()
        .get(header::CACHE_CONTROL)
        .map(|v| v.to_str().unwrap())
        .unwrap_or("")
        .to_owned();
    let body = to_bytes(res.into_body(), 1_048_576).await.unwrap();
    (code, cache, serde_json::from_slice(&body).unwrap())
}

#[tokio::test]
async fn only_runtime_is_public_and_failed_edits_do_not_modify_disk() {
    let tmp = tempfile::tempdir().unwrap();
    let root = std::path::PathBuf::from(env!("CARGO_MANIFEST_DIR"))
        .parent()
        .unwrap()
        .to_owned();
    let app = App::new(root, tmp.path().to_owned()).unwrap();
    let mut session = Session::anonymous(app.clone());
    let router = |session: Session| routes().layer(Extension(session)).with_state(app.clone());
    let public = router(session.clone());
    let (status, _, body) = request(&public, "GET", "/runtime", Value::Null).await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(body, json!({"configExists":false,"apiUrl":app.api_url()}));
    assert_eq!(
        request(&public, "GET", "", Value::Null).await.0,
        StatusCode::UNAUTHORIZED
    );
    app.save_config(&existing()).unwrap();
    session.user = Some(crate::User {
        id: 1,
        email: "user@example.org".into(),
        role: "manager".into(),
        name: None,
        profile: json!({}),
    });
    let manager = router(session.clone());
    for (method, suffix) in [
        ("GET", ""),
        ("PUT", ""),
        ("POST", "/test-email"),
        ("POST", "/validate-openai-key"),
    ] {
        assert_eq!(
            request(&manager, method, suffix, json!({})).await.0,
            StatusCode::FORBIDDEN
        );
    }
    session.user.as_mut().unwrap().role = "admin".into();
    let admin = router(session);
    let (status, cache, body) = request(&admin, "GET", "", Value::Null).await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(cache, "private, no-store");
    assert_eq!(body["openai"]["apiKey"], SECRET_MASK);
    let file = tmp.path().join("config.json");
    let before = std::fs::read(&file).unwrap();
    let invalid = json!({"environment":{"auth":{"authorizedEmails":[]}}});
    assert_eq!(
        request(&admin, "PUT", "", invalid).await.0,
        StatusCode::BAD_REQUEST
    );
    assert_eq!(std::fs::read(&file).unwrap(), before);
    assert_eq!(
        request(
            &admin,
            "POST",
            "/validate-openai-key",
            json!({"apiKey":" "})
        )
        .await
        .2,
        json!({"valid":true})
    );
    assert_eq!(
        request(
            &admin,
            "POST",
            "/validate-openai-key",
            json!({"apiKey":null})
        )
        .await
        .0,
        StatusCode::BAD_REQUEST
    );
    assert_eq!(
        request(
            &admin,
            "POST",
            "/test-email",
            json!({"email":"x@y.z,a@b.c"})
        )
        .await
        .0,
        StatusCode::BAD_REQUEST
    );
    let change = json!({"openai":{"apiKey":SECRET_MASK},"ai":{"autoGenerateTitlesOnUpload":true}});
    assert_eq!(request(&admin, "PUT", "", change).await.0, StatusCode::OK);
    let stored: Value = serde_json::from_slice(&std::fs::read(file).unwrap()).unwrap();
    assert_eq!(stored["openai"]["apiKey"], "stored-key");
    assert_eq!(stored["ai"]["autoGenerateTitlesOnUpload"], true);
    assert_eq!(stored, app.raw_config());
}
