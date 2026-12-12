use super::{B64, Vapid, preferences, unavailable};
use crate::{ApiError, ApiResult, App, email::translate};
use axum::http::{HeaderValue, Request, StatusCode, header};
use base64::Engine;
use futures_util::future::join_all;
use rusqlite::{Connection, params};
use serde_json::{Value, json};
use std::time::Duration;
use url::Url;
use web_push_native::{WebPushBuilder, p256::PublicKey};

// Subscriptions contain bearer endpoints and client encryption keys. Validate
// data loaded from older databases just as strictly as newly posted records.
const PROVIDERS: &[&str] = &[
    "fcm.googleapis.com",
    "android.googleapis.com",
    "push.services.mozilla.com",
    "push.apple.com",
    "notify.windows.com",
];

pub(super) struct Device {
    pub endpoint: String,
    pub p256dh: String,
    pub auth: String,
    builder: WebPushBuilder,
}

impl Device {
    pub fn new(endpoint: &str, p256dh: &str, auth: &str) -> Option<Self> {
        if endpoint.len() > 4096 || p256dh.len() != 87 || auth.len() != 22 {
            return None;
        }
        let url = Url::parse(endpoint).ok()?;
        let host = url.domain()?;
        if url.scheme() != "https"
            || !url.username().is_empty()
            || url.password().is_some()
            || url.port().is_some()
            || url.fragment().is_some()
            || url.path() == "/"
            || url.as_str() != endpoint
            || !PROVIDERS.iter().any(|&provider| {
                host == provider
                    || host
                        .strip_suffix(provider)
                        .is_some_and(|s| s.ends_with('.'))
            })
        {
            return None;
        }
        let key = PublicKey::from_sec1_bytes(&B64.decode(p256dh).ok()?).ok()?;
        let secret = B64.decode(auth).ok()?.try_into().ok()?;
        let builder = WebPushBuilder::new(endpoint.parse().ok()?, key, secret);
        Some(Self {
            endpoint: endpoint.into(),
            p256dh: p256dh.into(),
            auth: auth.into(),
            builder,
        })
    }

    pub(super) fn request(&self, vapid: &Vapid<'_>, payload: &[u8]) -> Option<Request<Vec<u8>>> {
        let mut request = self
            .builder
            .clone()
            .with_vapid(&vapid.key, vapid.subject)
            .build(payload)
            .ok()?;
        // Preserve the previous Web Push provider retention period. VAPID
        // authorization still expires independently after 12 hours.
        request
            .headers_mut()
            .insert("ttl", HeaderValue::from_static("2419200"));
        request
            .headers_mut()
            .get_mut(header::AUTHORIZATION)?
            .set_sensitive(true);
        Some(request)
    }

    async fn send(&self, app: &App, vapid: &Vapid<'_>, payload: &[u8]) -> Option<StatusCode> {
        let mut request = reqwest::Request::try_from(self.request(vapid, payload)?).ok()?;
        *request.timeout_mut() = Some(Duration::from_secs(10));
        // The shared client disables redirects. Never log the URL, error or
        // response body, which can all contain the endpoint's bearer token.
        app.client
            .execute(request)
            .await
            .ok()
            .map(|response| response.status())
    }
}

/// No caller-supplied role or cached login state authorizes a background send.
pub(super) fn subscriptions(
    db: &Connection,
    id: Option<i64>,
    admin_only: bool,
) -> ApiResult<Vec<Device>> {
    let mut statement = db.prepare(
        "SELECT s.endpoint, s.p256dh, s.auth FROM push_subscriptions AS s
         JOIN users AS u ON u.id = s.user_id
         WHERE (?1 IS NULL OR u.id = ?1) AND u.is_active = 1 AND u.status = 'active'
           AND (u.role = 'admin' OR (u.role = 'manager' AND ?1 IS NOT NULL AND NOT ?2))",
    )?;
    let result = statement.query_map(params![id, admin_only], |row| {
        let endpoint: String = row.get(0)?;
        let p256dh: String = row.get(1)?;
        let auth: String = row.get(2)?;
        Ok(Device::new(&endpoint, &p256dh, &auth))
    })?;
    Ok(result
        .filter_map(Result::transpose)
        .collect::<rusqlite::Result<_>>()?)
}

pub(super) fn record(
    db: &Connection,
    device: &Device,
    status: Option<StatusCode>,
) -> ApiResult<bool> {
    // A request may complete after a device refreshed its keys. Update only
    // the registration that received this request. Keep transient failures.
    let key = params![device.endpoint, device.auth, device.p256dh];
    if status.is_some_and(|s| s.is_success()) {
        db.execute(
            "UPDATE push_subscriptions SET last_used_at = datetime('now')
             WHERE endpoint = ? AND auth = ? AND p256dh = ?",
            key,
        )?;
        return Ok(true);
    }
    if matches!(status, Some(StatusCode::GONE | StatusCode::NOT_FOUND)) {
        db.execute(
            "DELETE FROM push_subscriptions WHERE endpoint = ? AND auth = ? AND p256dh = ?",
            key,
        )?;
    }
    tracing::warn!(status = status.map(|s| s.as_u16()), "Push delivery failed");
    Ok(false)
}

fn job_tag(event: &str) -> Option<&'static str> {
    match event {
        "imageOptimizationComplete" | "imageOptimizationFailed" => Some("image-optimization"),
        "videoProcessingComplete" | "videoProcessingFailed" => Some("video-optimization"),
        "videoReprocessingComplete" | "videoReprocessingFailed" => Some("video-reprocessing"),
        "aiTitlesComplete" | "aiTitlesFailed" => Some("ai-titles"),
        _ => None,
    }
}

fn tag(event: &str) -> String {
    match event {
        "databaseBackupCompleted" => return "database-backup".to_owned(),
        "passkeyCreated" => return "user-created-passkey".to_owned(),
        "mfaEnabled" => return "user-setup-mfa".to_owned(),
        _ => {}
    }
    let mut name = String::new();
    for c in event.chars() {
        if c.is_ascii_uppercase() {
            name.push('-');
        }
        name.push(c.to_ascii_lowercase());
    }
    name
}

pub(super) fn message(app: &App, event: &str, details: &Value) -> Value {
    // Some historic catalog keys differ from the user-facing preference.
    let prefix = match event {
        "passkeyCreated" => "userCreatedPasskey",
        "mfaEnabled" => "userSetupMFA",
        _ => event,
    };
    let (title, tag) = if let Some(job) = job_tag(event) {
        (event.to_owned(), job.to_owned())
    } else {
        (format!("{prefix}Title"), tag(event))
    };
    let body = match (event, details["action"].as_str()) {
        ("folderDeleted", Some("deleted")) => "folderDeletedBodyWithDeleted".to_owned(),
        ("folderDeleted", Some("released")) => "folderDeletedBodyWithReleased".to_owned(),
        ("folderDeleted", _) => "folderDeletedBodyEmpty".to_owned(),
        _ => format!("{prefix}Body"),
    };
    let mut value = json!({
        "title": translate(app, &title, details),
        "body": translate(app, &body, details),
        "icon": "/icon-192.png", "badge": "/icon-192.png",
        "tag": tag,
        "requireInteraction": matches!(event, "albumViewMilestone" | "lowDiskSpace" | "versionUpdate"),
    });
    // Only forward fields used by the service worker, never the entire event.
    if event == "photoDownloaded" {
        value["data"] = json!({
            "type": "photo-download", "album": details["albumName"], "filename": details["filename"]
        });
    } else if event == "albumViewMilestone" {
        let album = details["albumName"].as_str().unwrap_or_default();
        let number = &details["milestone"];
        let milestone = number
            .as_str()
            .map(str::to_owned)
            .unwrap_or_else(|| number.to_string());
        value["tag"] = format!("milestone-{album}-{milestone}").into();
    } else if event.starts_with("folder") {
        value["data"] = json!({ "type": event });
    }
    value
}

/// The push service limit includes the encryption header, delimiter and tag.
/// A long list of album names may exceed one record. Keep valid JSON and UTF-8.
pub(super) fn encode(mut value: Value) -> ApiResult<Vec<u8>> {
    const MAX_CLEAR_BYTES: usize = 4096 - 103;
    let bytes = serde_json::to_vec(&value)?;
    if bytes.len() <= MAX_CLEAR_BYTES {
        return Ok(bytes);
    }
    let body = value["body"].as_str().unwrap_or_default();
    let keep = body
        .len()
        .saturating_sub(bytes.len() - MAX_CLEAR_BYTES + '…'.len_utf8());
    value["body"] = format!("{}…", &body[..body.floor_char_boundary(keep)]).into();
    Ok(serde_json::to_vec(&value)?)
}

pub(super) async fn deliver(
    app: &App,
    id: Option<i64>,
    event: &str,
    details: Value,
) -> ApiResult<usize> {
    let config = app.config();
    let Some(vapid) = Vapid::load(&config) else {
        return if event == "testNotification" {
            Err(unavailable())
        } else {
            Ok(0)
        };
    };
    let admin_only = match preferences::enabled(&config, event) {
        Some(false) => return Ok(0),
        Some(true) => true,
        None if id.is_some() && (event == "testNotification" || job_tag(event).is_some()) => false,
        None => {
            tracing::warn!(event, "Unknown push event");
            return Ok(0);
        }
    };
    let devices = subscriptions(&app.db()?, id, admin_only)?;
    if devices.is_empty() {
        return Ok(0);
    }
    let payload = encode(message(app, event, &details))?;
    let mut accepted = 0;
    let mut failed = false;
    // Bound concurrent requests and never keep a DB connection open over I/O.
    for group in devices.chunks(8) {
        let results = join_all(
            group
                .iter()
                .map(|device| device.send(app, &vapid, &payload)),
        )
        .await;
        let db = app.db()?;
        for (device, response) in group.iter().zip(results) {
            if record(&db, device, response)? {
                accepted += 1;
            } else if !matches!(response, Some(StatusCode::GONE | StatusCode::NOT_FOUND)) {
                failed = true;
            }
        }
    }
    // Scheduled notifications can retry a failed batch. Never re-send to
    // devices that already accepted it, or retry for permanently gone endpoints.
    if failed && accepted == 0 && event != "testNotification" {
        return Err(ApiError::new(
            StatusCode::BAD_GATEWAY,
            "Push delivery failed",
        ));
    }
    Ok(accepted)
}
