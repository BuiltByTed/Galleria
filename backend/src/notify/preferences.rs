//! The same catalog drives the settings UI, persisted defaults and delivery checks.

use crate::{ApiError, ApiResult, App, Session};
use axum::{Extension, Json, extract::State};
use serde_json::{Map, Value, json};

type Entry = (&'static str, bool, &'static str);

const CATEGORIES: &[(&str, &[Entry])] = &[
    (
        "security",
        &[
            ("userInvited", true, "✉️"),
            ("userAcceptedInvite", true, "✅"),
            ("userDeleted", true, "🗑️"),
            ("userRoleChanged", true, "👤"),
            ("passkeyCreated", true, "🔑"),
            ("passkeyDeleted", true, "🔓"),
            ("mfaEnabled", true, "🔐"),
            ("mfaDisabled", true, "🔓"),
            ("passwordChanged", true, "🔒"),
            ("adminPasswordReset", true, "🔄"),
            ("failedLoginAttempts", true, "⚠️"),
        ],
    ),
    (
        "content",
        &[
            ("albumCreated", true, "📁"),
            ("albumPublished", true, "🌐"),
            ("albumUnpublished", true, "🔒"),
            ("albumDeleted", true, "🗑️"),
            ("folderCreated", true, "📂"),
            ("folderPublished", true, "🌐"),
            ("folderUnpublished", true, "🔒"),
            ("folderDeleted", true, "🗑️"),
            ("homepageUpdated", false, "🏠"),
            ("largePhotoUpload", true, "📸"),
            ("shareLinkCreated", true, "🔗"),
            ("shareLinkShared", true, "📤"),
            ("shareLinkAccessed", false, "👁️"),
            ("shareLinkExpired", false, "⏰"),
            ("shareLinkExpiredAccessed", true, "🚫"),
            ("photoDownloaded", false, "⬇️"),
            ("albumViewMilestone", true, "🎉"),
        ],
    ),
    (
        "system",
        &[
            ("configUpdated", true, "⚙️"),
            ("smtpSettingsChanged", true, "📧"),
            ("brandingUpdated", false, "🎨"),
            ("lowDiskSpace", true, "💾"),
            ("databaseBackupCompleted", true, "💼"),
            ("versionUpdate", true, "🚀"),
        ],
    ),
];

fn entries() -> impl Iterator<Item = Entry> {
    CATEGORIES
        .iter()
        .flat_map(|(_, entries)| entries.iter().copied())
}

pub(super) fn enabled(config: &Value, event: &str) -> Option<bool> {
    entries()
        .find(|(name, _, _)| *name == event)
        .map(|(key, default, _)| {
            config["notificationPreferences"][key]
                .as_bool()
                .unwrap_or(default)
        })
}

fn normalized(saved: &Value) -> Map<String, Value> {
    entries()
        .map(|(key, default, _)| {
            (
                key.to_owned(),
                Value::Bool(saved[key].as_bool().unwrap_or(default)),
            )
        })
        .collect()
}

fn categories() -> Vec<Value> {
    CATEGORIES.iter().map(|(category, entries)| {
        let items: Vec<Value> = entries.iter().map(|(key, _, icon)| json!({
            "key": key,
            "icon": icon,
            "titleKey": format!("settings.notifications.types.{key}.title"),
            "descriptionKey": format!("settings.notifications.types.{key}.description"),
        })).collect();
        json!({
            "key": category,
            "titleKey": format!("settings.notifications.categories.{category}.title"),
            "descriptionKey": format!("settings.notifications.categories.{category}.description"),
            "notifications": items,
        })
    }).collect()
}

pub(super) async fn get(
    State(app): State<App>,
    Extension(session): Extension<Session>,
) -> ApiResult<Json<Value>> {
    session.admin()?;
    Ok(Json(json!({
        "success": true,
        "preferences": normalized(&app.config()["notificationPreferences"]),
        "categories": categories(),
    })))
}

pub(super) async fn update(
    State(app): State<App>,
    Extension(session): Extension<Session>,
    Json(input): Json<Value>,
) -> ApiResult<Json<Value>> {
    session.admin()?;
    let changes = input["preferences"]
        .as_object()
        .ok_or_else(|| ApiError::bad("Invalid notification preferences"))?;
    save(&app, Some(changes)).await
}

pub(super) async fn reset(
    State(app): State<App>,
    Extension(session): Extension<Session>,
) -> ApiResult<Json<Value>> {
    session.admin()?;
    save(&app, None).await
}

pub(super) async fn save(
    app: &App,
    changes: Option<&Map<String, Value>>,
) -> ApiResult<Json<Value>> {
    let _lock = app.config_lock.lock().await;
    let mut config = app.raw_config();
    let mut preferences = match changes {
        Some(_) => normalized(&config["notificationPreferences"]),
        None => normalized(&Value::Null),
    };
    if let Some(changes) = changes {
        for (key, value) in changes {
            if !value.is_boolean() || !preferences.contains_key(key) {
                return Err(ApiError::bad("Invalid notification preferences"));
            }
            preferences.insert(key.clone(), value.clone());
        }
    }
    config["notificationPreferences"] = Value::Object(preferences);
    app.save_config(&config)?;
    Ok(Json(
        json!({"success": true, "preferences": config["notificationPreferences"]}),
    ))
}
