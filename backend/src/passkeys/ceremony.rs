//! Translate SimpleWebAuthn's browser JSON and persisted COSE keys to
//! webauthn-rs. All origins come from deployment configuration.
use super::store::decode_id;
use crate::{ApiError, ApiResult, App};
use base64::{Engine, engine::general_purpose::URL_SAFE_NO_PAD as B64};
use chrono::{SecondsFormat, Utc};
use serde::{Deserialize, Serialize};
use serde_cbor_2::Value as Cbor;
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use url::Url;
use webauthn_rs::prelude::{
    COSEKey, Credential, DiscoverableAuthentication, PasskeyRegistration, PublicKeyCredential,
    RegisterPublicKeyCredential, Uuid, Webauthn, WebauthnBuilder,
};
use webauthn_rs_core::{
    internals::AuthenticatorData,
    proto::{
        Authentication, CollectedClientData, CredentialV3, Registration, UserVerificationPolicy,
    },
};

pub(super) struct RelyingParty {
    webauthn: Webauthn,
    origin: Url,
    rp_id: String,
}

#[derive(Serialize, Deserialize)]
pub(super) struct Assertion {
    state: DiscoverableAuthentication,
    challenge: Vec<u8>,
}

pub(super) struct Verified {
    pub counter: u32,
    pub backup_eligible: bool,
    pub backup_state: bool,
}

fn env(key: &str) -> Option<String> {
    std::env::var(key).ok().filter(|s| !s.is_empty())
}

fn config_error() -> ApiError {
    ApiError::internal("Invalid passkey configuration")
}

impl RelyingParty {
    pub fn from_app(app: &App) -> ApiResult<Self> {
        let site = app.site_url();
        let origin = env("ORIGIN").unwrap_or_else(|| {
            if site.is_empty() {
                "http://localhost:3000".to_owned()
            } else {
                site
            }
        });
        let name = env("RP_NAME").unwrap_or_else(|| "Galleria".into());
        Self::new(&origin, env("RP_ID").as_deref(), &name)
    }

    pub fn new(origin: &str, rp: Option<&str>, name: &str) -> ApiResult<Self> {
        let url = Url::parse(origin).map_err(|_| config_error())?;
        if !matches!(url.scheme(), "http" | "https") {
            return Err(config_error());
        }
        let origin = Url::parse(&url.origin().ascii_serialization()).map_err(|_| config_error())?;
        let rp_id = rp
            .or_else(|| origin.host_str())
            .ok_or_else(config_error)?
            .to_owned();
        let webauthn = WebauthnBuilder::new(&rp_id, &origin)
            .and_then(|builder| builder.rp_name(name).build())
            .map_err(|_| config_error())?;
        Ok(Self {
            webauthn,
            origin,
            rp_id,
        })
    }

    pub fn registration(
        &self,
        user_id: i64,
        email: &str,
        display_name: &str,
        existing: &[Value],
    ) -> ApiResult<(Value, PasskeyRegistration)> {
        let mut exclude = Vec::new();
        let mut legacy_ids = Vec::new();
        for key in existing {
            let Some(id) = key["credentialID"].as_str() else {
                continue;
            };
            // A legacy double-encoded ID can be longer than a credential.
            if let Ok(raw) = B64.decode(id) {
                if let Some(legacy) = std::str::from_utf8(&raw).ok().and_then(decode_id) {
                    legacy_ids.push(legacy);
                }
                if !raw.is_empty() && raw.len() <= 1023 {
                    exclude.push(raw);
                }
            }
        }
        exclude.extend(legacy_ids);
        let (mut options, state) = self
            .webauthn
            .start_passkey_registration(
                Uuid::from_u128(user_id as u128),
                email,
                display_name,
                Some(exclude),
            )
            .map_err(|_| config_error())?;
        // Preserve the exact handle originally issued by SimpleWebAuthn.
        // This is an opaque identifier returned during discoverable login.
        options.public_key.user.id = handle(user_id);
        let mut options = serde_json::to_value(options.public_key)?;
        let selection = &mut options["authenticatorSelection"];
        selection["residentKey"] = json!("required");
        selection["requireResidentKey"] = json!(true);
        Ok((options, state))
    }

    pub fn register(
        &self,
        input: Value,
        state: PasskeyRegistration,
        name: String,
    ) -> Option<Value> {
        let reg: RegisterPublicKeyCredential = serde_json::from_value(input).ok()?;
        if reg.type_ != "public-key"
            || reg.raw_id.is_empty()
            || reg.id != B64.encode(&reg.raw_id)
            || reg
                .extensions
                .cred_props
                .as_ref()
                .and_then(|props| props.rk)
                == Some(false)
        {
            return None;
        }
        let credential: Credential = self
            .webauthn
            .finish_passkey_registration(&reg, &state)
            .ok()?
            .into();
        if !credential.user_verified || credential.cred_id != reg.raw_id {
            return None;
        }
        // Persist the credential's COSE map, not the attestation, browser
        // supplied publicKey field, or a crate-specific serialization.
        #[derive(Deserialize)]
        struct Attestation<'a> {
            #[serde(rename = "authData", borrow)]
            data: &'a [u8],
        }
        let object: Attestation =
            serde_cbor_2::from_slice(&reg.response.attestation_object).ok()?;
        let acd = AuthenticatorData::<Registration>::try_from(object.data)
            .ok()?
            .acd?;
        if acd.credential_id != credential.cred_id
            || COSEKey::try_from(&acd.credential_pk).ok()? != credential.cred
        {
            return None;
        }
        let public_key = serde_cbor_2::to_vec(&acd.credential_pk).ok()?;
        Some(json!({
            "id": Uuid::new_v4().to_string(), "name": name,
            "created_at": Utc::now().to_rfc3339_opts(SecondsFormat::Millis, true),
            "credentialID": reg.id, "credentialPublicKey": B64.encode(public_key),
            "counter": credential.counter, "transports": reg.response.transports,
            "backupEligible": credential.backup_eligible, "backupState": credential.backup_state,
        }))
    }

    pub fn assertion(&self) -> ApiResult<(Value, Assertion)> {
        let (options, state) = self
            .webauthn
            .start_discoverable_authentication()
            .map_err(|_| config_error())?;
        let mut public = serde_json::to_value(&options.public_key)?;
        public["allowCredentials"] = json!([]);
        Ok((
            public,
            Assertion {
                state,
                challenge: options.public_key.challenge,
            },
        ))
    }

    pub fn verify(
        &self,
        input: Value,
        assertion: Assertion,
        key: &Value,
        user_id: i64,
        step_up: bool,
    ) -> Option<Verified> {
        let response: PublicKeyCredential = serde_json::from_value(input).ok()?;
        let id = key["credentialID"].as_str()?;
        if response.type_ != "public-key"
            || response.raw_id.is_empty()
            || response.id != B64.encode(&response.raw_id)
            || (id != response.id && id != B64.encode(&response.id))
        {
            return None;
        }
        match response.get_user_unique_id() {
            Some(value) if value == handle(user_id) => (),
            None if step_up => (),
            _ => return None,
        }
        let browser = &response.response;
        let client: CollectedClientData = serde_json::from_slice(&browser.client_data_json).ok()?;
        let data =
            AuthenticatorData::<Authentication>::try_from(browser.authenticator_data.as_slice())
                .ok()?;
        let old = u32::try_from(key["counter"].as_u64()?).ok()?;
        // SimpleWebAuthn did not previously store backup eligibility. Pin the
        // first signed value for those keys and reject any later change.
        if client.type_ != "webauthn.get"
            || client.origin != self.origin
            || client.cross_origin.unwrap_or(false)
            || client.challenge != assertion.challenge
            || browser.authenticator_data.get(..32)?
                != Sha256::digest(self.rp_id.as_bytes()).as_slice()
            || !data.user_present
            || !data.user_verified
            || data.acd.is_some()
            || (data.backup_state && !data.backup_eligible)
            || key["backupEligible"]
                .as_bool()
                .is_some_and(|b| b != data.backup_eligible)
            || ((data.counter > 0 || old > 0) && data.counter <= old)
        {
            return None;
        }
        let bytes = B64.decode(key["credentialPublicKey"].as_str()?).ok()?;
        let public: Cbor = serde_cbor_2::from_slice(&bytes).ok()?;
        match &public {
            Cbor::Map(map) if map.get(&Cbor::Integer(3)) == Some(&Cbor::Integer(-8)) => {
                // webauthn-rs 0.6 cannot verify the Ed25519 algorithm offered
                // by the previous server. Only accept that exact COSE key type
                // and verify the WebAuthn assertion's original signed bytes.
                if map.get(&Cbor::Integer(1))? != &Cbor::Integer(1)
                    || map.get(&Cbor::Integer(-1))? != &Cbor::Integer(6)
                {
                    return None;
                }
                let Cbor::Bytes(x) = map.get(&Cbor::Integer(-2))? else {
                    return None;
                };
                let verifier =
                    ed25519_dalek::VerifyingKey::from_bytes(x.as_slice().try_into().ok()?).ok()?;
                let signature = ed25519_dalek::Signature::from_slice(&browser.signature).ok()?;
                let mut signed = browser.authenticator_data.clone();
                signed.extend_from_slice(&Sha256::digest(&browser.client_data_json));
                verifier.verify_strict(&signed, &signature).ok()?;
            }
            _ => {
                let mut credential: Credential = CredentialV3 {
                    cred_id: response.raw_id.clone(),
                    cred: COSEKey::try_from(&public).ok()?,
                    counter: old,
                    verified: true,
                    registration_policy: UserVerificationPolicy::Required,
                }
                .into();
                credential.backup_eligible = data.backup_eligible;
                credential.backup_state = key["backupState"].as_bool().unwrap_or(false);
                let verified = self
                    .webauthn
                    .finish_discoverable_authentication_v2(&response, assertion.state, credential)
                    .ok()?;
                if !verified.user_verified() || verified.counter() != data.counter {
                    return None;
                }
            }
        }
        Some(Verified {
            counter: data.counter,
            backup_eligible: data.backup_eligible,
            backup_state: data.backup_state,
        })
    }
}

fn handle(user: i64) -> Vec<u8> {
    format!("user-{user}").into_bytes()
}
