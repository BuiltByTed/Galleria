//! Browser telemetry is optional and delivered only through the gallery server.
//! Installation reporting is separate and requires an explicit opt-in.
mod events;
mod location;
mod metrics;
#[cfg(test)]
mod tests;

use crate::{ApiError, ApiResult, App, RequestInfo};
use axum::{
    Extension, Json, Router,
    extract::State,
    http::{HeaderMap, HeaderValue, StatusCode, header},
    routing::{get, post},
};
use base64::{Engine, engine::general_purpose::STANDARD};
use chrono::{SecondsFormat, Utc};
use serde_json::{Value, json};
use std::{io::Write, net::IpAddr, time::Duration};
use tokio::sync::Mutex;
use url::Url;

pub use location::{geoip, start};

pub fn routes() -> Router<App> {
    Router::new()
        .route(
            "/api/analytics/track",
            post(track).options(|| async { StatusCode::NO_CONTENT }),
        )
        .route("/api/metrics/query", post(metrics::deprecated))
        .route("/api/metrics/stats", get(metrics::dashboard))
        .route("/api/metrics/visitor-locations", get(metrics::dashboard))
        .route("/api/metrics/visitors-over-time", get(metrics::dashboard))
        .route("/api/metrics/pageviews-by-hour", get(metrics::dashboard))
}

struct OpenObserve {
    base: Url,
    stream: String,
    authorization: HeaderValue,
}

pub fn valid_openobserve(settings: &Value) -> bool {
    OpenObserve::new(settings).is_some()
}

impl OpenObserve {
    fn new(settings: &Value) -> Option<Self> {
        if settings["enabled"] != true {
            return None;
        }
        let mut base = Url::parse(settings["endpoint"].as_str()?).ok()?;
        if !matches!(base.scheme(), "http" | "https")
            || !base.username().is_empty()
            || base.password().is_some()
            || base.query().is_some()
            || base.fragment().is_some()
        {
            return None;
        }
        let org = settings["organization"].as_str()?;
        if matches!(org.trim(), "" | "." | "..") {
            return None;
        }
        base.path_segments_mut().ok()?.pop_if_empty().push(org);
        let stream = settings["stream"].as_str()?;
        // Also used as a quoted identifier by our predefined dashboard queries.
        if stream.is_empty()
            || stream.starts_with('.')
            || !stream
                .bytes()
                .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_' | b'.'))
        {
            return None;
        }
        let token = settings["serviceToken"].as_str().unwrap_or("");
        let mut authorization = if !token.is_empty() {
            if token.trim().is_empty() {
                return None;
            }
            HeaderValue::from_str(&format!("Bearer {token}")).ok()?
        } else {
            let username = settings["username"].as_str()?;
            let password = settings["password"].as_str()?;
            if username.trim().is_empty() || password.is_empty() {
                return None;
            }
            let encoded = STANDARD.encode(format!("{username}:{password}"));
            HeaderValue::from_str(&format!("Basic {encoded}")).ok()?
        };
        authorization.set_sensitive(true);
        Some(Self {
            base,
            stream: stream.into(),
            authorization,
        })
    }

    fn current(app: &App) -> Option<Self> {
        Self::new(&app.config()["analytics"]["openobserve"])
    }

    fn post(&self, client: &reqwest::Client, operation: &str) -> reqwest::RequestBuilder {
        let mut url = self.base.clone();
        {
            let mut path = url.path_segments_mut().expect("HTTP endpoint");
            if operation != "_search" {
                path.push(&self.stream);
            }
            path.push(operation);
        }
        client
            .post(url)
            .header(header::AUTHORIZATION, self.authorization.clone())
            .header(header::CONTENT_TYPE, "application/json")
            .timeout(Duration::from_secs(5))
    }

    async fn deliver(&self, client: &reqwest::Client, operation: &str, body: String) {
        // Never log upstream response bodies, credentials, or provider URLs.
        if !matches!(self.post(client, operation).body(body).send().await, Ok(resp) if resp.status().is_success())
        {
            tracing::warn!("Analytics delivery failed");
        }
    }
}

async fn track(
    State(app): State<App>,
    Extension(info): Extension<RequestInfo>,
    headers: HeaderMap,
    Json(body): Json<Value>,
) -> ApiResult<Json<Value>> {
    let success = Json(json!({"success": true}));
    let Some(connection) = OpenObserve::current(&app) else {
        return Ok(success);
    };
    // Global origin middleware validates either header. Unlike other API
    // requests, analytics cannot be submitted without a browser origin.
    if ![header::ORIGIN, header::REFERER]
        .iter()
        .any(|key| headers.get(key).is_some_and(|h| !h.is_empty()))
    {
        return Err(ApiError::forbidden("Unauthorized origin"));
    }
    let input = match &body {
        Value::Array(items) => items.as_slice(),
        item => std::slice::from_ref(item),
    };
    if !(1..=20).contains(&input.len()) {
        return Err(ApiError::bad("Expected 1 to 20 events"));
    }
    let now = Utc::now();
    let ip = info
        .ip
        .parse::<IpAddr>()
        .ok()
        .map(|ip| ip.to_canonical().to_string());
    let mut lines = Vec::with_capacity(input.len());
    for item in input {
        let mut event =
            events::sanitize(item, now).ok_or_else(|| ApiError::bad("Invalid analytics event"))?;
        if let Some(ip) = &ip {
            event["client_ip"] = Value::String(ip.clone());
        }
        lines.push(event.to_string());
    }
    connection
        .deliver(&app.client, "_multi", lines.join("\n"))
        .await;
    Ok(success)
}

/// Fire-and-forget so provider availability never blocks authentication.
pub fn login(app: &App, success: bool, failure_reason: Option<&str>) {
    let Some(connection) = OpenObserve::current(app) else {
        return;
    };
    let mut event = json!({
        "event_type": if success { "login_succeeded" } else { "login_failed" },
        "timestamp": Utc::now().to_rfc3339_opts(SecondsFormat::Millis, true),
    });
    if !success {
        event["failure_reason"] = json!(match failure_reason {
            Some("no_email") => "no_email",
            Some("unauthorized") => "unauthorized",
            _ => "failed",
        });
    }
    let client = app.client.clone();
    tokio::spawn(async move {
        connection
            .deliver(&client, "_json", json!([event]).to_string())
            .await;
    });
}

pub fn installation(app: &App, complete: bool) {
    if std::env::var("GALLERIA_INSTALL_ANALYTICS").as_deref() != Ok("true") {
        return;
    }
    static CHECKING: Mutex<()> = Mutex::const_new(());
    // Ignore extra setup status probes while a request is already in flight.
    let guard = if complete {
        None
    } else {
        let Ok(guard) = CHECKING.try_lock() else {
            return;
        };
        Some(guard)
    };
    let app = app.clone();
    let event = if complete {
        "setup_complete"
    } else {
        "installation_started"
    };
    tokio::spawn(async move {
        let _guard = guard;
        if report_installation(
            &app,
            event,
            "https://galleria.website/api/analytics/install",
        )
        .await
        .is_err()
        {
            tracing::warn!("Installation reporting failed");
        }
    });
}

async fn report_installation(app: &App, event: &str, endpoint: &str) -> anyhow::Result<()> {
    // Synchronize the two marker updates without taking the configuration lock.
    static INSTALL_LOCK: Mutex<()> = Mutex::const_new(());
    let _lock = INSTALL_LOCK.lock().await;
    let path = app.data.join(".installation-analytics.json");
    let mut tracking = match tokio::fs::symlink_metadata(&path).await {
        Ok(metadata) if metadata.is_file() && metadata.len() <= 4096 => {
            serde_json::from_slice::<Value>(&tokio::fs::read(&path).await?).unwrap_or_default()
        }
        Ok(_) => anyhow::bail!("Unexpected installation marker"),
        Err(err) if err.kind() == std::io::ErrorKind::NotFound => Value::Null,
        Err(err) => return Err(err.into()),
    };
    if !tracking.is_object() {
        tracking = json!({});
    }
    if tracking[event] == true {
        return Ok(());
    }
    let response = app
        .client
        .post(endpoint)
        .timeout(Duration::from_secs(5))
        .json(&json!({
            "event_type": event,
            "timestamp": Utc::now().to_rfc3339_opts(SecondsFormat::Millis, true)
        }))
        .send()
        .await?;
    anyhow::ensure!(response.status().is_success(), "Installation event failed");
    tracking[event] = Value::Bool(true);
    let mut temp = tempfile::NamedTempFile::new_in(app.data.as_ref())?;
    temp.write_all(&serde_json::to_vec(&tracking)?)?;
    temp.persist(path)?;
    Ok(())
}
