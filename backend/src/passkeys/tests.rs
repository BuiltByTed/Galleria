use super::*;
use base64::{Engine, engine::general_purpose::URL_SAFE_NO_PAD as B64};
use p256::ecdsa::{Signature, SigningKey, signature::Signer};
use serde_cbor_2::Value::{Bytes, Integer, Map, Text};
use sha2::{Digest, Sha256};

const ORIGIN: &str = "https://gallery.example.org:8443";
const RP: &str = "gallery.example.org";
const CREDENTIAL: &[u8] = b"test-device-id";

fn relying_party() -> RelyingParty {
    RelyingParty::new(ORIGIN, Some(RP), "Galleria").unwrap()
}

fn client_data(operation: &str, options: &Value, origin: &str) -> Vec<u8> {
    serde_json::to_vec(&json!({
        "type": operation, "challenge":options["challenge"],
        "origin":origin, "crossOrigin":false,
    }))
    .unwrap()
}

fn authenticator_data(rp_id: &str, flags: u8, count: u32) -> Vec<u8> {
    let mut data = Sha256::digest(rp_id).to_vec();
    data.push(flags);
    data.extend(count.to_be_bytes());
    data
}

fn registration(key: &SigningKey, options: &Value, origin: &str, flags: u8) -> Value {
    let point = key.verifying_key().to_encoded_point(false);
    let cose = Map([
        (Integer(1), Integer(2)),
        (Integer(3), Integer(-7)),
        (Integer(-1), Integer(1)),
        (Integer(-2), Bytes(point.x().unwrap().to_vec())),
        (Integer(-3), Bytes(point.y().unwrap().to_vec())),
    ]
    .into());
    let mut data = authenticator_data(options["rp"]["id"].as_str().unwrap(), flags, 0);
    data.extend([0; 16]);
    data.extend((CREDENTIAL.len() as u16).to_be_bytes());
    data.extend(CREDENTIAL);
    data.extend(serde_cbor_2::to_vec(&cose).unwrap());
    let attestation = Map([
        (Text("fmt".into()), Text("none".into())),
        (Text("attStmt".into()), Map(Default::default())),
        (Text("authData".into()), Bytes(data)),
    ]
    .into());
    json!({
        "type":"public-key", "rawId":B64.encode(CREDENTIAL), "id":B64.encode(CREDENTIAL),
        "clientExtensionResults": {"credProps":{"rk":true}},
        "response":{
            "clientDataJSON":B64.encode(client_data("webauthn.create", options, origin)),
            "attestationObject":B64.encode(serde_cbor_2::to_vec(&attestation).unwrap()),
            "transports":["internal"],
        }
    })
}

fn assertion(
    options: &Value,
    origin: &str,
    flags: u8,
    count: u32,
    sign: impl FnOnce(&[u8]) -> Vec<u8>,
) -> Value {
    let client = client_data("webauthn.get", options, origin);
    let data = authenticator_data(options["rpId"].as_str().unwrap(), flags, count);
    let mut message = data.clone();
    message.extend(Sha256::digest(&client));
    json!({
        "type":"public-key", "rawId":B64.encode(CREDENTIAL), "id":B64.encode(CREDENTIAL),
        "clientExtensionResults": {},
        "response":{
            "userHandle":B64.encode("user-42"),
            "clientDataJSON":B64.encode(client),
            "authenticatorData":B64.encode(data),
            "signature":B64.encode(sign(&message)),
        }
    })
}

fn roundtrip<T: Serialize + DeserializeOwned>(v: &T) -> T {
    serde_json::from_value(serde_json::to_value(v).unwrap()).unwrap()
}

#[test]
fn registration_preserves_canonical_ids_and_also_excludes_legacy_encodings() {
    let rp = relying_party();
    let stored = B64.encode("existing-passkey");
    let legacy = B64.encode(CREDENTIAL);
    let records = [
        json!({"credentialID":stored}),
        json!({"credentialID":B64.encode(&legacy)}),
    ];
    let (options, _) = rp
        .registration(42, "user@example.org", "User", &records)
        .unwrap();
    let excluded = options["excludeCredentials"].as_array().unwrap();
    assert_eq!(excluded[0]["id"], stored);
    assert!(excluded.iter().any(|entry| entry["id"] == legacy));
    let (public, _) = rp.assertion().unwrap();
    assert_eq!(public["allowCredentials"], json!([]));
    assert!(!public.to_string().contains(&stored));
}

#[test]
fn registration_and_authentication_use_browser_json_and_enforce_user_verification() {
    let rp = relying_party();
    let key = SigningKey::random(&mut rand::rngs::OsRng);
    let (options, state) = rp
        .registration(42, "user@example.org", "User", &[])
        .unwrap();
    assert_eq!(options["rp"]["id"], RP);
    assert_eq!(options["user"]["id"], B64.encode("user-42"));
    assert_eq!(options["authenticatorSelection"]["residentKey"], "required");
    assert_eq!(
        options["authenticatorSelection"]["userVerification"],
        "required"
    );
    let no_uv = registration(&key, &options, ORIGIN, 0x41);
    assert!(
        rp.register(no_uv, roundtrip(&state), "No UV".into())
            .is_none()
    );
    let input = registration(&key, &options, ORIGIN, 0x45);
    let mut unresolvable = input.clone();
    unresolvable["clientExtensionResults"]["credProps"]["rk"] = json!(false);
    assert!(
        rp.register(unresolvable, roundtrip(&state), "Nonresident".into())
            .is_none()
    );
    let mut stored = rp
        .register(input, roundtrip(&state), "Laptop".into())
        .unwrap();
    assert_eq!(stored["credentialID"], B64.encode(CREDENTIAL));
    assert_eq!(stored["name"], "Laptop");
    assert_eq!(stored["counter"], 0);
    assert_eq!(stored["transports"], json!(["internal"]));

    let (options, state) = rp.assertion().unwrap();
    assert_eq!(options["allowCredentials"], json!([]));
    assert_eq!(options["userVerification"], "required");
    let sign = |message: &[u8]| {
        let signature: Signature = key.sign(message);
        signature.to_der().as_bytes().to_vec()
    };
    let input = assertion(&options, ORIGIN, 5, 1, sign);
    let result = rp
        .verify(input.clone(), roundtrip(&state), &stored, 42, false)
        .unwrap();
    assert_eq!(result.counter, 1);
    assert!(
        rp.verify(input.clone(), roundtrip(&state), &stored, 43, false)
            .is_none()
    );
    for rejected in [
        assertion(&options, ORIGIN, 1, 1, sign),
        assertion(&options, "https://gallery.example.org", 5, 1, sign),
        assertion(&options, ORIGIN, 5, 1, |_| vec![0; 64]),
        assertion(&options, ORIGIN, 13, 1, sign),
        assertion(&rp.assertion().unwrap().0, ORIGIN, 5, 1, sign),
    ] {
        assert!(
            rp.verify(rejected, roundtrip(&state), &stored, 42, false)
                .is_none()
        );
    }
    stored["counter"] = json!(1);
    assert!(rp.verify(input, state, &stored, 42, false).is_none());
}

#[test]
fn legacy_ed25519_and_double_encoded_id_work_only_with_valid_signed_data() {
    let rp = relying_party();
    let key = ed25519_dalek::SigningKey::from_bytes(&[7; 32]);
    let public = Map([
        (Integer(1), Integer(1)),
        (Integer(3), Integer(-8)),
        (Integer(-1), Integer(6)),
        (Integer(-2), Bytes(key.verifying_key().to_bytes().to_vec())),
    ]
    .into());
    let stored = json!({
        "credentialID": B64.encode(B64.encode(CREDENTIAL)),
        "credentialPublicKey": B64.encode(serde_cbor_2::to_vec(&public).unwrap()),
        "counter":0,
    });
    let (options, state) = rp.assertion().unwrap();
    let sign = |message: &[u8]| key.sign(message).to_bytes().to_vec();
    let input = assertion(&options, ORIGIN, 0x1d, 0, sign);
    let result = rp
        .verify(input, roundtrip(&state), &stored, 42, false)
        .unwrap();
    assert!(result.backup_eligible && result.backup_state);
    for rejected in [
        assertion(&options, "https://other.example.org", 0x1d, 0, sign),
        assertion(&options, ORIGIN, 0x19, 0, sign),
        assertion(&options, ORIGIN, 0x1d, 0, |_| vec![0; 64]),
        assertion(&rp.assertion().unwrap().0, ORIGIN, 0x1d, 0, sign),
    ] {
        assert!(
            rp.verify(rejected, roundtrip(&state), &stored, 42, false)
                .is_none()
        );
    }
}

fn temporary_app() -> (tempfile::TempDir, App) {
    let dir = tempfile::tempdir().unwrap();
    let app = App::new(dir.path().to_owned(), dir.path().join("data")).unwrap();
    (dir, app)
}

#[test]
fn challenges_are_session_specific_single_use_purpose_bound_and_expiring() {
    let (_dir, app) = temporary_app();
    let session = Session::anonymous(app.clone());
    let other = Session::anonymous(app);
    let (_, state) = relying_party().assertion().unwrap();
    remember(&session, REAUTH, Some(42), Some("id"), &state).unwrap();
    let read =
        |s: &Session, purpose: &str, user, id: &str| take::<Assertion>(s, purpose, user, Some(id));
    assert!(read(&other, REAUTH, Some(42), "id").is_none());
    assert!(read(&session, AUTHENTICATE, None, "id").is_none());
    assert!(read(&session, REAUTH, Some(42), "stale").is_none());
    assert!(read(&session, REAUTH, Some(42), "id").is_some());
    assert!(read(&session, REAUTH, Some(42), "id").is_none());
    remember(&session, REAUTH, Some(42), Some("id"), &state).unwrap();
    assert!(read(&session, REAUTH, Some(43), "id").is_none());
    remember(&session, REAUTH, Some(42), Some("id"), &state).unwrap();
    let mut expired = session.get(REAUTH).unwrap();
    expired["expires"] = json!(0);
    session.put(REAUTH, expired);
    assert!(read(&session, REAUTH, Some(42), "id").is_none());
}

#[test]
fn store_prevents_duplicates_stale_updates_and_lockout() {
    let (_dir, app) = temporary_app();
    let mut db = app.db().unwrap();
    db.execute("INSERT INTO users(id,email,auth_methods) VALUES (42,'a@example.org','[]'),(43,'b@example.org','[]')", []).unwrap();
    db.execute(
        "INSERT INTO users(id,email,passkeys) VALUES (44,'broken@example.org','unreadable')",
        [],
    )
    .unwrap();
    let id = B64.encode(CREDENTIAL);
    let key = json!({"id":"my-key","credentialID":id,"counter":0});
    store::add(&mut db, 42, &key).unwrap();
    assert_eq!(store::lookup(&db, &id).unwrap(), Some((42, key.clone())));
    assert!(store::add(&mut db, 43, &key).is_err());
    let double = json!({"id":"other","credentialID":B64.encode(&id),"counter":0});
    assert!(store::add(&mut db, 43, &double).is_err());
    let result = || ceremony::Verified {
        counter: 1,
        backup_eligible: false,
        backup_state: false,
    };
    assert!(store::advance(&mut db, 42, &key, result()).unwrap());
    assert!(!store::advance(&mut db, 42, &key, result()).unwrap());
    assert_eq!(
        store::remove(&mut db, 42, "my-key").unwrap_err().status,
        StatusCode::CONFLICT
    );
    db.execute(
        "UPDATE users SET google_id = 'provider-id' WHERE id = 42",
        [],
    )
    .unwrap();
    store::remove(&mut db, 42, "my-key").unwrap();
    let methods: String = db
        .query_row("SELECT auth_methods FROM users WHERE id=42", [], |row| {
            row.get(0)
        })
        .unwrap();
    assert_eq!(methods, "[]");
    store::add(&mut db, 43, &double).unwrap();
    assert_eq!(store::lookup(&db, &id).unwrap(), Some((43, double)));
    db.execute("UPDATE users SET is_active=0 WHERE id=43", [])
        .unwrap();
    assert!(store::lookup(&db, &id).unwrap().is_none());
}

#[tokio::test]
async fn account_endpoints_return_safe_views_and_consume_zero_counter_proofs_once() {
    let (_dir, app) = temporary_app();
    let origin = std::env::var("ORIGIN")
        .ok()
        .filter(|value| !value.is_empty())
        .unwrap_or_else(|| app.site_url());
    let origin = if origin.is_empty() {
        "http://localhost:3000"
    } else {
        &origin
    };
    app.db().unwrap().execute(
        "INSERT INTO users(id,email,auth_methods,google_id) VALUES (42,'user@example.org','[\"google\"]','provider-id')",
        []
    ).unwrap();
    let mut owner = Session::anonymous(app.clone());
    owner.user = Some(User {
        id: 42,
        email: "user@example.org".into(),
        role: "viewer".into(),
        name: None,
        profile: json!({}),
    });
    let login = Session::anonymous(app.clone());
    let key = SigningKey::random(&mut rand::rngs::OsRng);
    let sign = |message: &[u8]| {
        let signature: Signature = key.sign(message);
        signature.to_der().as_bytes().to_vec()
    };
    let state = State(app.clone());
    assert_eq!(
        register_options(state.clone(), Extension(login.clone()))
            .await
            .unwrap_err()
            .status,
        StatusCode::UNAUTHORIZED
    );
    let Json(options) = register_options(state.clone(), Extension(owner.clone()))
        .await
        .unwrap();
    let credential = registration(&key, &options, origin, 0x45);
    let Json(added) = register_verify(
        state.clone(),
        Extension(owner.clone()),
        Json(json!({"name":"  Device  ","credential":credential})),
    )
    .await
    .unwrap();
    assert_eq!(added["passkey"]["name"], "Device");
    let id = &added["passkey"]["id"];
    let Json(keys) = list(state.clone(), Extension(owner.clone())).await.unwrap();
    let public = &keys["passkeys"][0];
    assert_eq!(public["id"], *id);
    assert!(public.get("created_at").is_some());
    assert_eq!(public.as_object().unwrap().len(), 3);

    let Json(options) = auth_options(state.clone(), Extension(login.clone()))
        .await
        .unwrap();
    let credential = assertion(&options, origin, 5, 0, sign);
    let body = json!({"credential":credential, "sessionId":options["sessionId"]});
    let Json(result) = auth_verify(state.clone(), Extension(login.clone()), Json(body.clone()))
        .await
        .unwrap();
    assert_eq!(result["success"], true);
    assert_eq!(login.get("passkeyId").as_ref(), Some(id));
    assert_eq!(
        auth_verify(state.clone(), Extension(login), Json(body))
            .await
            .unwrap_err()
            .status,
        StatusCode::BAD_REQUEST
    );

    let Json(options) = reauth_options(state.clone(), Extension(owner.clone()))
        .await
        .unwrap();
    let credential = assertion(&options, origin, 5, 0, sign);
    let session_id = options["sessionId"].as_str().unwrap();
    verify_reauth(&app, &owner, &credential, session_id)
        .await
        .unwrap();
    assert_eq!(
        verify_reauth(&app, &owner, &credential, session_id)
            .await
            .unwrap_err()
            .body["code"],
        "passkey_challenge_invalid"
    );
    let Json(deleted) = remove(
        state.clone(),
        Extension(owner.clone()),
        Path(id.as_str().unwrap().to_owned()),
    )
    .await
    .unwrap();
    assert_eq!(deleted["success"], true);
    assert_eq!(
        reauth_options(state, Extension(owner))
            .await
            .unwrap_err()
            .body["code"],
        "no_passkeys"
    );
}
