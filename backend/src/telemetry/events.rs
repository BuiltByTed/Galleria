// Keep these field allowlists in sync with shared/analytics-event.js. The server
// independently sanitizes events, including those sent by older cached bundles.
use chrono::{DateTime, SecondsFormat, Utc};
use regex::Regex;
use serde_json::{Value, json};
use std::sync::LazyLock;
use url::Url;

const TYPES: &str = "
  pageview photo_click photo_navigation photo_download modal_close album_navigation
  external_link_click dropdown_interaction error search login_succeeded logout
  admin_tab_change album_created album_deleted photo_uploaded photo_deleted
  photo_moved admin_external_links_update admin_branding_update admin_avatar_upload
  album_renamed album_publish_toggle album_homepage_toggle album_moved_to_folder
  share_link_created share_link_deleted ai_title_generation_started
  ai_title_generation_stopped image_optimization_started image_optimization_stopped
  photo_title_edited photo_order_saved photo_shuffle photo_retry_optimization
  photo_retry_ai folder_created folder_deleted folder_renamed folder_publish_toggle
  admin_config_settings_saved admin_user_invited admin_user_deleted
  admin_user_role_changed admin_mfa_reset admin_password_reset_sent shared_album_view
  video_play video_pause video_ended video_progress video_seek video_quality_change
  video_session_summary";
const TEXT: &str = "direction navigation_source action dropdown_type close_reason
  tab_name scope section role old_role new_role quality";
const NUMBERS: &str = "screen_width screen_height viewport_width viewport_height
  view_duration_ms result_count photo_count link_count field_count
  expiration_minutes album_count albums_updated current_time_seconds
  duration_seconds watch_percentage total_watch_time_seconds completion_percentage
  milestone_percentage from_time_seconds to_time_seconds seek_distance_seconds
  max_percentage_reached play_count pause_count seek_count engagement_rate";
const FLAGS: &str = "published show_on_homepage expires_never force_regenerate
  manually_stopped delete_albums automatic";

fn http_origin(value: &Value) -> Option<String> {
    let url = Url::parse(value.as_str()?).ok()?;
    matches!(url.scheme(), "http" | "https").then(|| url.origin().ascii_serialization())
}

pub(super) fn referrer(value: &Value) -> String {
    http_origin(value).unwrap_or_else(|| "direct".into())
}

fn strip_query(s: &str, max: usize) -> String {
    s.split(['?', '#'])
        .next()
        .unwrap_or_default()
        .chars()
        .take(max)
        .collect()
}

pub(super) fn page_path(value: &Value) -> String {
    static PUBLIC: LazyLock<Regex> = LazyLock::new(|| {
        Regex::new(r"(?i)^/(?:album/[^/]+|video/[^/]+/[^/]+|admin(?:/[a-z-]+)*|auth/error|logs|license|setup|primes|404|429)?/?$").unwrap()
    });
    let path = strip_query(value.as_str().unwrap_or("/"), 1024);
    let route = path.split('/').nth(1).unwrap_or("").to_ascii_lowercase();
    if matches!(route.as_str(), "shared" | "invite" | "reset-password") {
        format!("/{route}")
    } else if PUBLIC.is_match(&path) && !path.starts_with("//") && !path.contains('\\') {
        path
    } else {
        "/404".into()
    }
}

pub(super) fn sanitize(input: &Value, now: DateTime<Utc>) -> Option<Value> {
    let kind = input["event_type"].as_str()?;
    if !TYPES.split_ascii_whitespace().any(|t| t == kind) {
        return None;
    }
    let path = page_path(&input["page_path"]);
    let at = input["timestamp"]
        .as_str()
        .and_then(|s| DateTime::parse_from_rfc3339(s).ok())
        .map(|date| date.with_timezone(&Utc))
        .filter(|time| (time.timestamp_millis() - now.timestamp_millis()).abs() <= 300_000)
        .unwrap_or(now);
    let mut event = json!({
        "event_type": kind,
        "page_path": path,
        "page_url": http_origin(&input["page_url"]).unwrap_or_default() + &path,
        "referrer": referrer(&input["referrer"]),
        "timestamp": at.to_rfc3339_opts(SecondsFormat::Millis, true),
        "_timestamp": at.timestamp_millis() * 1000
    });
    if path == "/" || path.starts_with("/album/") || path.starts_with("/video/") {
        if let Some(album) = input["album"].as_str() {
            event["album"] = Value::String(album.chars().take(256).collect());
        }
        for key in ["photo_id", "video_id"] {
            if key == "photo_id" && path.starts_with("/video/") {
                continue;
            }
            if let Some(value) = input[key].as_str() {
                event[key] = Value::String(strip_query(value, 512));
            }
        }
    }
    if let Some(origin) = http_origin(&input["link_url"]) {
        event["link_url"] = Value::String(origin);
    }
    for key in TEXT.split_ascii_whitespace() {
        if let Some(text) = input[key].as_str() {
            event[key] = Value::String(text.chars().take(128).collect());
        }
    }
    for key in NUMBERS.split_ascii_whitespace() {
        if let Some(number) = input[key]
            .as_f64()
            .filter(|n| (0.0..=2_147_483_647.0).contains(n))
        {
            event[key] = Value::from(number.round() as i64);
        }
    }
    for key in FLAGS.split_ascii_whitespace() {
        if input[key].is_boolean() {
            event[key] = input[key].clone();
        }
    }
    Some(event)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn strip_private_urls_and_identifiers_at_ingestion() {
        let now = Utc::now();
        for name in ["invite", "reset-password", "shared"] {
            let event = sanitize(
                &json!({
                    "event_type": "pageview",
                    "page_path": format!("/{name}/private?token=private"),
                    "referrer": "https://gallery.test/reset-password/private",
                    "page_url": "https://gallery.test/invite/private#private",
                    "user_email": "private", "album":"private", "photo_id":"private",
                    "secret_key_hash":"private", "client_ip":"private",
                    "timestamp":"2142-01-01T00:00:00Z", "_timestamp": 42
                }),
                now,
            )
            .unwrap();
            assert!(!event.to_string().contains("private"));
            assert_eq!(event["page_path"], format!("/{name}"));
            assert_eq!(event["referrer"], "https://gallery.test");
            assert_eq!(event["_timestamp"], now.timestamp_millis() * 1000);
        }
        assert!(sanitize(&json!(["pageview"]), now).is_none());
        assert!(sanitize(&json!({"event_type":"unexpected"}), now).is_none());
    }

    #[test]
    fn preserve_public_view_data_in_microseconds() {
        let now: DateTime<Utc> = "2026-11-01T14:00:05Z".parse().unwrap();
        let event = sanitize(
            &json!({"event_type":"modal_close", "photo_id":"A/B?key=x",
            "page_path":"/album/A", "view_duration_ms": 1242.9,
            "timestamp":"2026-11-01T14:00:00Z"}),
            now,
        )
        .unwrap();
        assert_eq!(event["_timestamp"], now.timestamp_micros() - 5_000_000);
        assert_eq!(event["view_duration_ms"], 1243);
        assert_eq!(event["photo_id"], "A/B");
    }
}
