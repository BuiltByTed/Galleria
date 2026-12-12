//! Manager-facing AI title suggestions and the shared batch/CLI generator.
mod media;
mod provider;

use crate::{ApiError, ApiResult, App, Session, jobs, notify, static_json};
use axum::{
    Extension, Json, Router,
    extract::{Query, State},
    http::header::CACHE_CONTROL,
    response::{IntoResponse, Response},
    routing::{get, post},
};
use futures_util::{StreamExt, stream};
use media::Media;
use serde::Deserialize;
use serde_json::{Value, json};
use std::time::Duration;
use tokio::{sync::Semaphore, time::sleep};

pub fn routes() -> Router<App> {
    Router::new()
        .route("/api/ai-titles/status", get(status))
        .route("/api/ai-titles/availability", get(availability))
        .route("/api/ai-titles/check-missing", get(check_missing))
        .route("/api/ai-titles/stop", post(stop))
        .route("/api/ai-titles/generate-single", post(single))
        .route("/api/ai-titles/retry-photo", post(single))
        .route("/api/ai-titles/generate", post(start))
}

fn key(app: &App) -> ApiResult<String> {
    app.raw_config()["openai"]["apiKey"]
        .as_str()
        .map(str::trim)
        .filter(|value| !value.is_empty() && *value != "********")
        .map(str::to_owned)
        .ok_or_else(|| ApiError::bad("OpenAI API key not configured"))
}

fn language(app: &App, requested: Option<&str>) -> &'static str {
    let config = app.config();
    let locale = requested
        .filter(|s| !s.is_empty())
        .or_else(|| config["branding"]["language"].as_str())
        .unwrap_or("en");
    provider::language_name(locale)
}

async fn status(
    State(app): State<App>,
    Extension(session): Extension<Session>,
) -> ApiResult<Response> {
    session.manager()?;
    Ok(jobs::ai_status(&app))
}

async fn availability(
    State(app): State<App>,
    Extension(session): Extension<Session>,
) -> ApiResult<Response> {
    session.manager()?;
    Ok((
        [(CACHE_CONTROL, "no-store")],
        Json(json!({"configured": key(&app).is_ok()})),
    )
        .into_response())
}

async fn check_missing(
    State(app): State<App>,
    Extension(session): Extension<Session>,
) -> ApiResult<Response> {
    session.manager()?;
    let count: i64 = app.db()?.query_row(
        "SELECT COUNT(*) FROM image_metadata WHERE title IS NULL OR trim(title, char(9,10,11,12,13,32)) = ''",
        [], |row| row.get(0),
    )?;
    Ok((
        [(CACHE_CONTROL, "no-store")],
        Json(json!({
            "hasMissingTitles": count > 0, "missingCount": count
        })),
    )
        .into_response())
}

async fn stop(
    State(app): State<App>,
    Extension(session): Extension<Session>,
) -> ApiResult<Response> {
    session.manager()?;
    Ok(jobs::ai_stop(&app))
}

// Bulk generations, upload completions and interactive requests share a
// bound on concurrent image processing and outbound API calls.
static TITLE_SLOTS: Semaphore = Semaphore::const_new(4);

enum Mode<'a> {
    Preview,
    Save,
    Upload,
    Batch(Output<'a>),
}

// Uploads historically use title case. Keep English articles and prepositions
// lowercase inside a title, while preserving names such as "NYC" and "iPhone".
fn upload_title(text: &str) -> String {
    const MINOR: &[&str] = &[
        "a", "an", "and", "as", "at", "but", "by", "for", "in", "of", "on", "or", "the", "to",
        "with",
    ];
    let mut words = text.split_whitespace().peekable();
    let mut result = String::new();
    while let Some(word) = words.next() {
        let middle = !result.is_empty() && words.peek().is_some();
        if !result.is_empty() {
            result.push(' ');
        }
        let mut letters = word.chars();
        let lower = word.to_lowercase();
        if middle && MINOR.contains(&lower.as_str()) {
            result.push_str(&lower);
        } else if let Some(first) = letters.next() {
            if letters.as_str().chars().any(char::is_uppercase) {
                result.push_str(word);
            } else {
                result.extend(first.to_uppercase());
                result.push_str(letters.as_str());
            }
        }
    }
    result
}

async fn suggest(
    app: &App,
    item: &Media,
    api_key: &str,
    language: &str,
    mode: Mode<'_>,
) -> ApiResult<Option<String>> {
    let _permit = TITLE_SLOTS
        .acquire()
        .await
        .map_err(|_| ApiError::internal("Title generation stopped"))?;
    let (jpeg, stamp) = item.thumbnail(app).await?;
    let output = if let Mode::Batch(progress) = mode {
        Some(progress)
    } else {
        None
    };
    let mut title = provider::generate(&app.client, api_key, &jpeg, language, output).await?;
    if matches!(mode, Mode::Upload) && language == "English" {
        title = upload_title(&title);
    }
    if !matches!(mode, Mode::Preview) {
        let _guard = app.media_lock.lock().await;
        if !item.save(&app.db()?, &app.data, &stamp, &title)? {
            return Ok(None);
        }
    }
    Ok(Some(title))
}

async fn single(
    State(app): State<App>,
    Extension(session): Extension<Session>,
    Json(body): Json<Value>,
) -> ApiResult<Json<Value>> {
    session.manager()?;
    let album = body["album"].as_str().unwrap_or_default();
    let filename = body["filename"].as_str().unwrap_or_default();
    if !media::valid_media(album, filename) {
        return Err(ApiError::bad("Valid album and filename are required"));
    }
    let api_key = key(&app)?;
    let item = Media::get(&app.db()?, album, filename)?;
    let language = language(&app, body["language"].as_str());
    let dry_run = body["dryRun"] == true;
    let mode = if dry_run { Mode::Preview } else { Mode::Save };
    let title = suggest(&app, &item, &api_key, language, mode)
        .await?
        .ok_or_else(|| ApiError::conflict("Media changed during generation"))?;
    if !dry_run {
        refresh(&app).await;
    }
    Ok(Json(json!({"success": true, "title": title})))
}

/// Called only for a completed photo upload. The upload job owns the final
/// static refresh. Recheck the opt-in immediately before accessing the photo.
pub async fn generate_missing(
    app: &App,
    album: &str,
    filename: &str,
    locale: &str,
) -> ApiResult<Option<String>> {
    if app.raw_config()["ai"]["autoGenerateTitlesOnUpload"] != true
        || !crate::photos::is_image(filename)
    {
        return Ok(None);
    }
    let Ok(api_key) = key(app) else {
        return Ok(None);
    };
    let item = Media::get(&app.db()?, album, filename)?;
    if !item.missing() {
        return Ok(item.title);
    }
    suggest(
        app,
        &item,
        &api_key,
        language(app, Some(locale)),
        Mode::Upload,
    )
    .await
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Options {
    reconnect: Option<String>,
    force_regenerate: Option<String>,
}

async fn start(
    State(app): State<App>,
    Extension(session): Extension<Session>,
    Query(options): Query<Options>,
) -> ApiResult<Response> {
    let user = session.manager()?.id;
    let reconnect = options.reconnect.as_deref() == Some("true");
    let force = options.force_regenerate.as_deref() == Some("true");
    let worker = app.clone();
    jobs::ai_run(&app, &session, reconnect, move |progress| async move {
        let mut generated = 0;
        let result = run(&worker, force, Output::Stream(&progress), &mut generated).await;
        let event = if result.is_ok() {
            "aiTitlesComplete"
        } else {
            "aiTitlesFailed"
        };
        let config = worker.config();
        let album_name = config["branding"]["siteName"]
            .as_str()
            .filter(|n| !n.is_empty())
            .unwrap_or("Galleria");
        let mut details = json!({"albumName":album_name,"titlesGenerated":generated});
        if result.is_err() {
            details["error"] = json!("Title generation failed");
        }
        // Notification transport failures do not turn committed work into a failed job.
        tokio::spawn(async move {
            if notify::user(&worker, user, event, details).await.is_err() {
                tracing::warn!("Could not notify user about title generation");
            }
        });
        result
    })
}

pub async fn generate_all(app: &App, force: bool) -> ApiResult<()> {
    let mut generated = 0;
    run(app, force, Output::Cli, &mut generated).await
}

#[derive(Clone, Copy)]
enum Output<'a> {
    Stream(&'a jobs::Progress),
    Cli,
}

impl Output<'_> {
    fn send(self, line: String) {
        match self {
            Self::Stream(progress) => progress.send(line),
            Self::Cli => println!("{line}"),
        }
    }

    fn waiting(self, seconds: u64) {
        self.send(match self {
            Self::Stream(_) => json!({"type":"waiting","seconds":seconds}).to_string(),
            Self::Cli => format!("WAITING:{seconds}"),
        });
    }

    fn progress(self, current: usize, total: usize) {
        let percent = current * 100 / total;
        let message = format!("[{current}/{total}] ({percent}%)");
        self.send(match self {
            Self::Stream(_) => json!({
                "type":"progress", "current":current, "total":total, "percent":percent, "message": message
            }).to_string(),
            Self::Cli => message,
        });
    }
}

async fn refresh(app: &App) {
    if static_json::generate(app).await.is_err() {
        tracing::error!("Could not regenerate static album data after title updates");
    }
}

// jobs::ai_stop cancels by dropping the worker. Already committed titles
// must still be reflected in public album metadata after cancellation.
struct PendingRefresh<'a> {
    app: &'a App,
    dirty: bool,
}

impl Drop for PendingRefresh<'_> {
    fn drop(&mut self) {
        if self.dirty {
            let app = self.app.clone();
            tokio::spawn(async move { refresh(&app).await });
        }
    }
}

async fn run(app: &App, force: bool, output: Output<'_>, generated: &mut usize) -> ApiResult<()> {
    let api_key = key(app)?;
    let language = language(app, None);
    let reader = app.clone();
    let (items, mut skipped) =
        tokio::task::spawn_blocking(move || Media::pending(&reader.db()?, force)).await??;
    let total = items.len();
    output.send(format!("Found {total} images that need titles"));
    let key = api_key.as_str();
    let mut completed = 0;
    let mut errors = 0;
    let mut updates = PendingRefresh { app, dirty: false };
    let mut work = stream::iter(items.into_iter().enumerate())
        .map(|(index, item)| async move {
            if index > 0 {
                sleep(Duration::from_millis(300)).await;
            }
            let result = suggest(app, &item, key, language, Mode::Batch(output)).await;
            (item, result)
        })
        .buffer_unordered(2);
    while let Some((item, result)) = work.next().await {
        match result {
            Ok(Some(title)) => {
                *generated += 1;
                updates.dirty = true;
                let update = json!({"album":item.album, "filename":item.filename, "title":title});
                output.send(format!("TITLE_UPDATE:{update}"));
            }
            Ok(None) => skipped += 1,
            Err(error) if error.status == axum::http::StatusCode::CONFLICT => skipped += 1,
            Err(_) => {
                errors += 1;
                output.send("ERROR: Title generation reported an error".into());
            }
        }
        completed += 1;
        output.progress(completed, total);
    }
    if updates.dirty {
        refresh(app).await;
        updates.dirty = false;
    }
    output.send(format!("Processed: {generated}"));
    output.send(format!("Skipped: {skipped}"));
    output.send(format!("Errors: {errors}"));
    if errors > 0 {
        return Err(ApiError::internal(
            "Title generation failed for one or more items",
        ));
    }
    Ok(())
}

#[cfg(test)]
mod tests;
