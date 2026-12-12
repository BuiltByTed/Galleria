use crate::{ApiError, ApiResult, App, Session};
use axum::{Extension, Json, extract::State};
use serde_json::{Value, json};
use url::Url;

fn public_link(link: &Value) -> Option<Value> {
    let title = link["title"].as_str()?;
    let url = link["url"].as_str()?;
    if title.trim().is_empty()
        || title.chars().count() > 100
        || url.chars().count() > 2048
        || url.trim() != url
        || url.chars().any(|c| c == '\\' || c.is_control())
    {
        return None;
    }
    if url.starts_with('/') {
        if url.starts_with("//") {
            return None;
        }
    } else {
        let (scheme, rest) = url.split_once("://")?;
        if !matches!(scheme.to_ascii_lowercase().as_str(), "http" | "https")
            || rest.starts_with('/')
        {
            return None;
        }
        let parsed = Url::parse(url).ok()?;
        if !parsed.has_host() || !parsed.username().is_empty() || parsed.password().is_some() {
            return None;
        }
    }
    Some(json!({"title": title.trim(), "url": url}))
}

pub fn public_links(links: &Value) -> Value {
    Value::Array(
        links
            .as_array()
            .into_iter()
            .flatten()
            .filter_map(public_link)
            .take(50)
            .collect(),
    )
}

pub fn validate_links(links: &Value) -> ApiResult<Value> {
    if let Some(items) = links.as_array()
        && items.len() <= 50
    {
        let public = public_links(links);
        if public
            .as_array()
            .is_some_and(|list| list.len() == items.len())
        {
            return Ok(public);
        }
    }
    Err(ApiError::bad(
        "Provide up to 50 titled links with HTTP(S) URLs or site-relative paths",
    ))
}

pub(super) async fn read(State(app): State<App>) -> Json<Value> {
    Json(json!({"links": public_links(&app.config()["externalLinks"])}))
}

pub(super) async fn pages(State(app): State<App>) -> Json<Value> {
    Json(json!({"externalLinks": public_links(&app.config()["externalLinks"])}))
}

pub(super) async fn update(
    State(app): State<App>,
    Extension(session): Extension<Session>,
    Json(input): Json<Value>,
) -> ApiResult<Json<Value>> {
    session.manager()?;
    let links = validate_links(&input["links"])?;
    let _lock = app.config_lock.lock().await;
    let mut config = app.raw_config();
    config["externalLinks"] = links.clone();
    app.save_config(&config)?;
    Ok(Json(json!({"success": true, "links": links})))
}
