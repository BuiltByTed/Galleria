use crate::{ApiError, ApiResult, normalize_origin};
use serde_json::Value;

pub(super) const SECRET_MASK: &str = "********";

fn sensitive(key: &str) -> bool {
    matches!(
        key,
        "clientSecret"
            | "sessionSecret"
            | "password"
            | "apiKey"
            | "vapidPrivateKey"
            | "serviceToken"
            | "accessToken"
            | "refreshToken"
            | "privateKey"
            | "pass"
    )
}

pub(super) fn mask_secrets(value: &mut Value) {
    match value {
        Value::Object(fields) => {
            for (key, item) in fields {
                if sensitive(key) && !item.is_null() && item != "" {
                    *item = Value::from(SECRET_MASK);
                } else {
                    mask_secrets(item);
                }
            }
        }
        Value::Array(items) => items.iter_mut().for_each(mask_secrets),
        _ => {}
    }
}

// Objects merge recursively, arrays replace wholesale. While walking the patch,
// restore credential placeholders only from the matching key and array index.
fn merge(target: &mut Value, patch: &Value, previous: &Value, depth: usize) -> ApiResult<()> {
    if depth > 16 {
        return Err(ApiError::bad("Configuration is too deeply nested"));
    }
    match patch {
        Value::Object(fields) => {
            if !target.is_object() {
                *target = Value::Object(Default::default());
            }
            for (key, item) in fields {
                if matches!(key.as_str(), "__proto__" | "prototype" | "constructor") {
                    return Err(ApiError::bad("Unsupported configuration key"));
                }
                if sensitive(key) {
                    let value = item
                        .as_str()
                        .ok_or_else(|| ApiError::bad("A credential must be a string"))?;
                    target[key] = Value::from(if value == SECRET_MASK {
                        previous[key].as_str().unwrap_or_default()
                    } else {
                        value
                    });
                } else if target[key].is_object() && !item.is_object() {
                    return Err(ApiError::bad("A configuration section must be an object"));
                } else {
                    merge(&mut target[key], item, &previous[key], depth + 1)?;
                }
            }
        }
        Value::Array(values) => {
            let mut result = Vec::with_capacity(values.len());
            for (i, item) in values.iter().enumerate() {
                let mut next = Value::Null;
                merge(&mut next, item, &previous[i], depth + 1)?;
                result.push(next);
            }
            *target = Value::Array(result);
        }
        _ => *target = patch.clone(),
    }
    Ok(())
}

fn in_range(value: &Value, min: u64, max: u64) -> bool {
    value.as_u64().is_some_and(|n| (min..=max).contains(&n))
}

fn bitrate(value: &Value, digits: usize) -> bool {
    value
        .as_str()
        .and_then(|s| s.strip_suffix(['k', 'K']))
        .is_some_and(|n| {
            (1..=digits).contains(&n.len())
                && !n.starts_with('0')
                && n.bytes().all(|b| b.is_ascii_digit())
        })
}

pub fn check_optimization(settings: &Value) -> ApiResult<()> {
    if !settings.is_object()
        || settings
            .get("concurrency")
            .is_some_and(|v| !in_range(v, 1, 256))
    {
        return Err(ApiError::bad("Invalid optimization concurrency"));
    }
    if let Some(images) = settings.get("images") {
        if !images.is_object() {
            return Err(ApiError::bad("Invalid image settings"));
        }
        for (name, min, max) in [
            ("thumbnail", 128, 4096),
            ("modal", 512, 8192),
            ("download", 1024, 16383),
        ] {
            if let Some(image) = images.get(name)
                && (!in_range(&image["maxDimension"], min, max)
                    || !in_range(&image["quality"], 1, 100))
            {
                return Err(ApiError::bad(format!("Invalid image settings for {name}")));
            }
        }
    }
    let Some(video) = settings.get("video") else {
        return Ok(());
    };
    if !video.is_object()
        || video
            .get("segmentDuration")
            .is_some_and(|v| !in_range(v, 1, 10))
        || video
            .get("hardwareAcceleration")
            .is_some_and(|v| !v.is_boolean())
    {
        return Err(ApiError::bad("Invalid video settings"));
    }
    if let Some(resolutions) = video.get("resolutions") {
        let resolutions = resolutions
            .as_object()
            .filter(|items| items.values().any(|v| v["enabled"] == true))
            .ok_or_else(|| ApiError::bad("Enable at least one resolution"))?;
        for (name, item) in resolutions {
            let height = item["height"].as_u64().unwrap_or_default();
            if !matches!(height, 240 | 360 | 720 | 1080)
                || name != &format!("{height}p")
                || !item["enabled"].is_boolean()
                || !bitrate(&item["videoBitrate"], 6)
                || !bitrate(&item["audioBitrate"], 3)
            {
                return Err(ApiError::bad("Invalid video resolution or bitrate"));
            }
        }
    }
    Ok(())
}

fn text(value: &Value) -> &str {
    value.as_str().unwrap_or_default()
}

fn check_push(previous: &Value, push: &Value) -> ApiResult<()> {
    if !push.is_object() || push.get("enabled").is_some_and(|value| !value.is_boolean()) {
        return Err(ApiError::bad("Invalid push settings"));
    }
    let enabling = push["enabled"] == true && previous["enabled"] != true;
    let changed = |key: &str| previous.get(key) != push.get(key);
    if (enabling || changed("vapidPrivateKey") || changed("vapidPublicKey"))
        && !crate::notify::valid_vapid_pair(
            text(&push["vapidPrivateKey"]),
            text(&push["vapidPublicKey"]),
        )
    {
        return Err(ApiError::bad(
            "The VAPID private and public keys must form a valid pair",
        ));
    }
    if (enabling || changed("vapidSubject"))
        && !crate::notify::valid_subject(text(&push["vapidSubject"]))
    {
        return Err(ApiError::bad(
            "The VAPID contact must be a mailto: or HTTPS URL",
        ));
    }
    Ok(())
}

fn valid_origin(value: &str) -> bool {
    !crate::state::is_set(value) || normalize_origin(value).is_some()
}

fn string_array(value: &Value) -> bool {
    value
        .as_array()
        .is_some_and(|values| values.iter().all(Value::is_string))
}

fn check_environment(
    previous: &Value,
    env: &Value,
    google_secret: Option<String>,
) -> ApiResult<()> {
    let frontend = &env["frontend"];
    let backend = &env["backend"];
    let auth = &env["auth"];
    let security = &env["security"];
    let secret = text(&auth["sessionSecret"]).trim();
    if auth.get("sessionSecret") != previous["auth"].get("sessionSecret")
        && (secret.chars().count() < 32
            || secret == "CHANGE_ME_IN_PRODUCTION_OR_SETUP_WILL_GENERATE_ONE")
    {
        return Err(ApiError::bad(
            "A strong session secret of at least 32 characters is required",
        ));
    }
    if !in_range(&frontend["port"], 1, 65535)
        || !in_range(&backend["port"], 1, 65535)
        || !frontend["apiUrl"].is_string()
        || frontend.get("siteUrl").is_some_and(|v| !v.is_string())
        || !in_range(&security["rateLimitWindowMs"], 1, 2_147_483_647)
        || !in_range(&security["rateLimitMaxRequests"], 1, 9_007_199_254_740_991)
        || !string_array(&backend["allowedOrigins"])
        || !string_array(&security["allowedHosts"])
        || !string_array(&auth["authorizedEmails"])
    {
        return Err(ApiError::bad("Invalid environment settings"));
    }
    if !valid_origin(text(&frontend["apiUrl"]))
        || !valid_origin(text(&frontend["siteUrl"]))
        || backend["allowedOrigins"]
            .as_array()
            .into_iter()
            .flatten()
            .any(|value| normalize_origin(text(value)).is_none_or(|s| s.is_empty()))
    {
        return Err(ApiError::bad("Invalid site or API origin"));
    }
    let google = &auth["google"];
    let client_secret = google_secret
        .as_deref()
        .unwrap_or_else(|| text(&google["clientSecret"]));
    if google.get("enabled").is_some_and(|v| !v.is_boolean())
        || (google["enabled"] == true
            && (text(&google["clientId"]).trim().is_empty()
                || client_secret.trim().is_empty()
                || client_secret == SECRET_MASK
                || !auth["authorizedEmails"]
                    .as_array()
                    .into_iter()
                    .flatten()
                    .any(|v| !text(v).trim().is_empty())))
    {
        return Err(ApiError::bad(
            "Google sign-in requires credentials and an authorized email",
        ));
    }
    Ok(())
}

// An omitted or masked secret must never be forwarded to a new destination.
fn check_replacement(stored: &Value, replacement: &Value) -> ApiResult<()> {
    if !text(stored).is_empty() && (!replacement.is_string() || replacement == SECRET_MASK) {
        return Err(ApiError::bad(
            "Re-enter or clear the password before changing the destination",
        ));
    }
    Ok(())
}

pub(super) fn valid_email(address: &str, require_dot: bool) -> bool {
    crate::email::valid_recipient(address)
        && (!require_dot
            || address
                .split_once('@')
                .is_some_and(|(_, domain)| domain.contains('.')))
}

fn check_email(previous: &Value, email: &Value, patch: &Value) -> ApiResult<()> {
    if !email.is_object() || email.get("enabled").is_some_and(|v| !v.is_boolean()) {
        return Err(ApiError::bad("Invalid email settings"));
    }
    let smtp = &email["smtp"];
    if email["enabled"] == true
        && (!crate::email::valid_smtp_host(text(&smtp["host"]))
            || !in_range(&smtp["port"], 1, 65535)
            || !smtp["secure"].is_boolean()
            || !valid_email(text(&email["from"]["address"]), false))
    {
        return Err(ApiError::bad(
            "Valid SMTP server settings and a sender email are required",
        ));
    }
    if previous["smtp"]["host"] != smtp["host"] {
        check_replacement(
            &previous["smtp"]["auth"]["pass"],
            &patch["smtp"]["auth"]["pass"],
        )?;
    }
    Ok(())
}

fn check_analytics(
    previous: &Value,
    settings: &Value,
    patch: &Value,
    env: impl Fn(&str) -> Option<String>,
) -> ApiResult<()> {
    if !settings.is_object() || settings.get("enabled").is_some_and(|v| !v.is_boolean()) {
        return Err(ApiError::bad("Invalid analytics settings"));
    }
    let mut effective = settings.clone();
    let changed = previous["endpoint"] != settings["endpoint"];
    for (key, variable) in [
        ("username", "ANALYTICS_USERNAME"),
        ("password", "ANALYTICS_PASSWORD"),
        ("serviceToken", "ANALYTICS_SERVICE_TOKEN"),
    ] {
        if let Some(value) = env(variable) {
            if changed && key != "username" {
                return Err(ApiError::bad(
                    "The analytics destination is managed by the server while environment credentials are set",
                ));
            }
            effective[key] = Value::String(value);
        }
        if changed && key != "username" {
            check_replacement(&previous[key], &patch[key])?;
        }
    }
    if settings["enabled"] == true && !crate::telemetry::valid_openobserve(&effective) {
        return Err(ApiError::bad(
            "OpenObserve needs a valid endpoint, organization, stream and credentials",
        ));
    }
    Ok(())
}

pub fn updated_configuration(current: &Value, patch: &Value) -> ApiResult<Value> {
    with_overrides(current, patch, crate::state::env_value)
}

pub(super) fn with_overrides(
    current: &Value,
    patch: &Value,
    env: impl Fn(&str) -> Option<String>,
) -> ApiResult<Value> {
    if !patch.is_object() {
        return Err(ApiError::bad("Invalid configuration data"));
    }
    let mut result = current.clone();
    merge(&mut result, patch, current, 0)?;
    if let Some(branding) = patch.get("branding") {
        // Validate only changed fields, preserving legacy settings. Copy back
        // normalizations such as the old boolean header blur preference.
        let mut clean = branding.clone();
        crate::setup::validate_branding(&mut clean)?;
        if let Some(fields) = clean.as_object() {
            for (key, value) in fields {
                result["branding"][key] = value.clone();
            }
        }
    }
    if let Some(links) = patch.get("externalLinks") {
        result["externalLinks"] = crate::setup::validate_links(links)?;
    }
    if patch.get("pushNotifications").is_some() {
        check_push(&current["pushNotifications"], &result["pushNotifications"])?;
    }
    if let Some(environment) = patch.get("environment") {
        if environment.get("optimization").is_some() {
            check_optimization(&result["environment"]["optimization"])?;
        }
        check_environment(
            &current["environment"],
            &result["environment"],
            env("GOOGLE_CLIENT_SECRET"),
        )?;
    }
    if let Some(email) = patch.get("email") {
        check_email(&current["email"], &result["email"], email)?;
    }
    if let Some(analytics) = patch["analytics"].get("openobserve") {
        check_analytics(
            &current["analytics"]["openobserve"],
            &result["analytics"]["openobserve"],
            analytics,
            env,
        )?;
    }
    Ok(result)
}
