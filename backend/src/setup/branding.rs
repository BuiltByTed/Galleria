use crate::{ApiError, ApiResult, App, Session};
use axum::{Extension, Json, extract::State};
use regex::Regex;
use serde_json::{Value, json};
use std::sync::LazyLock;

fn valid(field: &str, value: &Value) -> bool {
    static LANGUAGE: LazyLock<Regex> =
        LazyLock::new(|| Regex::new(r"^[A-Za-z]{2,3}(-[A-Za-z]{2,4})?$").unwrap());
    match field {
        "shuffleHomepage" | "enableAnimatedBackground" => value.is_boolean(),
        "avatarCacheBust" => value.as_u64().is_some_and(|n| n <= 9_007_199_254_740_991),
        "headerOpacity" | "headerBorderOpacity" => {
            value.as_f64().is_some_and(|n| (0.0..=1.0).contains(&n))
        }
        "headerBlur" => value.as_f64().is_some_and(|n| (0.0..=20.0).contains(&n)),
        "gridColumns0" | "gridColumns600" | "gridColumns900" | "gridColumns1200"
        | "gridColumns1600" => value.as_u64().is_some_and(|n| (1..=8).contains(&n)),
        "headerTheme" | "headerDropdownTheme" | "photoGridTheme" => {
            matches!(value.as_str(), Some("light" | "dark"))
                || (field == "headerTheme" && value == "custom")
        }
        "primaryColor"
        | "secondaryColor"
        | "headerBackgroundColor"
        | "headerBorderColor"
        | "headerTextColor" => value.as_str().is_some_and(|s| {
            s.len() == 7 && s.starts_with('#') && s[1..].bytes().all(|b| b.is_ascii_hexdigit())
        }),
        "siteName" => value
            .as_str()
            .is_some_and(|s| !s.trim().is_empty() && s.chars().count() <= 500),
        "language" => value.as_str().is_some_and(|s| LANGUAGE.is_match(s)),
        "avatarPath" | "headerAvatarPath" | "faviconPath" => value.as_str().is_some_and(|s| {
            s.starts_with('/')
                && !s.starts_with("//")
                && s.chars().count() <= 500
                && !s.chars().any(|c| c.is_control() || c == '\\')
        }),
        "customCSS" => value.as_str().is_some_and(|s| {
            s.chars().count() <= 50_000 && !s.to_ascii_lowercase().contains("</style")
        }),
        "metaDescription" | "metaKeywords" | "photoLicense" => {
            value.as_str().is_some_and(|s| s.chars().count() <= 500)
        }
        _ => false,
    }
}

fn normalize(field: &str, value: &mut Value) {
    if field == "headerBlur"
        && let Some(enabled) = value.as_bool()
    {
        *value = json!(if enabled { 10 } else { 0 });
    }
}

pub fn validate_branding(updates: &mut Value) -> ApiResult<()> {
    let fields = updates
        .as_object_mut()
        .ok_or_else(|| ApiError::bad("Invalid branding settings"))?;
    for (field, value) in fields {
        normalize(field, value);
        if !valid(field, value) {
            return Err(ApiError::bad(format!("Invalid branding field: {field}")));
        }
    }
    Ok(())
}

// Filter old or hand-edited config as carefully as new input. Never serialize
// the complete config or arbitrary keys into the page's public runtime data.
pub fn public_branding(branding: &Value) -> Value {
    let mut result = json!({
        "siteName": "Galleria",
        "avatarPath": "/photos/avatar.png",
        "headerAvatarPath": "/photos/avatar-header.webp",
        "avatarCacheBust": 0,
        "primaryColor": "#4ade80",
        "secondaryColor": "#22c55e",
        "metaDescription": "Galleria",
        "metaKeywords": "photography, portfolio",
        "faviconPath": "/favicon.ico",
        "shuffleHomepage": true,
        "photoLicense": "cc-by",
        "language": "en",
        "enableAnimatedBackground": true,
        "headerTheme": "light",
        "headerBackgroundColor": "#e7e7e7",
        "headerTextColor": "#1e1e1e",
        "headerOpacity": 1,
        "headerBlur": 0,
        "headerBorderColor": "#1e1e1e",
        "headerBorderOpacity": 0.2,
        "headerDropdownTheme": "light",
        "photoGridTheme": "dark",
        "customCSS": ""
    });
    if let Some(fields) = branding.as_object() {
        for (field, value) in fields {
            let mut value = value.clone();
            normalize(field, &mut value);
            if valid(field, &value) && value != "" {
                result[field] = value;
            }
        }
    }
    result
}

pub(super) fn merge(config: &mut Value, patch: &Value) -> ApiResult<()> {
    if config["branding"].is_null() {
        config["branding"] = json!({});
    }
    let fields = config["branding"]
        .as_object_mut()
        .ok_or_else(|| ApiError::internal("Invalid stored branding settings"))?;
    let updates = patch
        .as_object()
        .ok_or_else(|| ApiError::bad("Invalid branding settings"))?;
    fields.extend(updates.clone());
    Ok(())
}

pub(super) async fn read(State(app): State<App>) -> Json<Value> {
    Json(if app.configured() {
        public_branding(&app.config()["branding"])
    } else {
        public_branding(&Value::Null)
    })
}

pub(super) async fn update(
    State(app): State<App>,
    Extension(session): Extension<Session>,
    Json(mut changes): Json<Value>,
) -> ApiResult<Json<Value>> {
    let user = session.manager()?;
    validate_branding(&mut changes)?;
    let (branding, shuffle_changed) = {
        let _lock = app.config_lock.lock().await;
        let mut config = app.raw_config();
        let old_shuffle = config["branding"]["shuffleHomepage"]
            .as_bool()
            .unwrap_or(true);
        merge(&mut config, &changes)?;
        app.save_config(&config)?;
        let changed = changes["shuffleHomepage"]
            .as_bool()
            .is_some_and(|new| old_shuffle != new);
        (public_branding(&config["branding"]), changed)
    };
    let updated_by = user.name.clone().unwrap_or_else(|| user.email.clone());
    let notify = app.clone();
    tokio::spawn(async move {
        let _ =
            crate::notify::send(&notify, "brandingUpdated", json!({"updatedBy": updated_by})).await;
    });
    if shuffle_changed && crate::static_json::generate(&app).await.is_err() {
        tracing::warn!("Failed to rebuild homepage data after changing shuffle setting");
    }
    Ok(Json(json!({
        "success": true,
        "message": "Branding configuration updated successfully",
        "branding": branding
    })))
}
