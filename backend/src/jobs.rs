//! Background media tasks. HTTP clients may disconnect or reconnect without
//! relaunching a batch. The application owns all state, including upload slots.
use crate::{ApiError, ApiResult, App, Session};
use axum::{
    Extension, Json, Router,
    extract::{Query, State},
    http::StatusCode,
    response::{IntoResponse, Response},
    routing::{get, post},
};
use serde::Deserialize;
use serde_json::{Value, json};
use std::{sync::Mutex, time::Instant};

mod stream;
mod uploads;
pub use stream::Progress;
use stream::Runner;
pub use uploads::queue_upload;

#[derive(Default)]
pub struct Jobs {
    images: Runner,
    video: Runner,
    gpu: Runner,
    titles: Runner,
    uploads: uploads::Uploads,
}

pub fn routes() -> Router<App> {
    Router::new()
        .route(
            "/api/image-optimization/settings",
            get(settings).put(save_settings),
        )
        .route("/api/image-optimization/status", get(image_status))
        .route("/api/image-optimization/stop", post(stop_images))
        .route("/api/image-optimization/optimize", post(optimize))
        .route("/api/image-optimization/retry-photo", post(uploads::retry))
        .route("/api/video-optimization/status", get(video_status))
        .route("/api/video-optimization/stop", post(stop_video))
        .route("/api/video-optimization/regenerate", post(regenerate))
        .route("/api/video-optimization/reprocess", post(reprocess))
        .route("/api/video-optimization/test-gpu", post(test_gpu))
        .route("/api/optimization-stream", get(uploads::stream))
}

pub fn ai_status(app: &App) -> Response {
    app.jobs.titles.status()
}

pub fn ai_stop(app: &App) -> Response {
    app.jobs.titles.stop()
}

pub fn ai_run<F, Fut>(app: &App, session: &Session, reconnect: bool, run: F) -> ApiResult<Response>
where
    F: FnOnce(Progress) -> Fut,
    Fut: Future<Output = ApiResult<()>> + Send + 'static,
{
    session.manager()?;
    app.jobs.titles.run(
        session,
        app.shutdown.clone(),
        "generate",
        reconnect,
        |progress| {
            let work = run(progress);
            async move {
                work.await?;
                Ok("AI title generation complete".to_owned())
            }
        },
    )
}

async fn image_status(
    State(app): State<App>,
    Extension(session): Extension<Session>,
) -> ApiResult<Response> {
    session.manager()?;
    Ok(app.jobs.images.status())
}

async fn video_status(
    State(app): State<App>,
    Extension(session): Extension<Session>,
) -> ApiResult<Response> {
    session.manager()?;
    Ok(app.jobs.video.status())
}

async fn stop_images(
    State(app): State<App>,
    Extension(session): Extension<Session>,
) -> ApiResult<Response> {
    session.manager()?;
    Ok(app.jobs.images.stop())
}

async fn stop_video(
    State(app): State<App>,
    Extension(session): Extension<Session>,
) -> ApiResult<Response> {
    session.manager()?;
    Ok(app.jobs.video.stop())
}

async fn settings(
    State(app): State<App>,
    Extension(session): Extension<Session>,
) -> ApiResult<Json<Value>> {
    session.manager()?;
    let config = app.config();
    let options = &config["environment"]["optimization"];
    let images = options
        .get("images")
        .filter(|v| v.is_object())
        .cloned()
        .unwrap_or_else(|| {
            json!({
                "thumbnail": {"quality":60, "maxDimension":640},
                "modal": {"quality":90, "maxDimension":2048},
                "download": {"quality":100, "maxDimension":4096}
            })
        });
    Ok(Json(
        json!({"concurrency": options["concurrency"].as_u64().unwrap_or(4), "images": images}),
    ))
}

fn settings_patch(body: &Value) -> ApiResult<Value> {
    // Support the legacy flat format as well as { images: { ... } }.
    let source = body.get("images").unwrap_or(body);
    let mut patch = json!({"images":{}});
    for name in ["thumbnail", "modal", "download"] {
        let size = &source[name];
        if !size.is_object() {
            return Err(ApiError::bad("Missing required settings"));
        }
        patch["images"][name] = json!({
            "quality": size["quality"],
            "maxDimension":size["maxDimension"]
        });
    }
    if let Some(value) = body.get("concurrency") {
        patch["concurrency"] = value.clone();
    }
    Ok(json!({"environment":{"optimization":patch}}))
}

async fn save_settings(
    State(app): State<App>,
    Extension(session): Extension<Session>,
    Json(body): Json<Value>,
) -> ApiResult<Json<Value>> {
    session.admin()?;
    let patch = settings_patch(&body)?;
    let _guard = app.config_lock.lock().await;
    let config = crate::settings::updated_configuration(&app.raw_config(), &patch)?;
    app.save_config(&config)?;
    Ok(Json(
        json!({"success":true, "settings": config["environment"]["optimization"]}),
    ))
}

#[derive(Deserialize, Default)]
struct Reconnect {
    #[serde(default)]
    reconnect: bool,
}

fn notify(app: &App, user: i64, event: &'static str, details: Value) {
    let app = app.clone();
    tokio::spawn(async move {
        if crate::notify::user(&app, user, event, details)
            .await
            .is_err()
        {
            tracing::warn!(event, "Could not send media job notification");
        }
    });
}

async fn optimize(
    State(app): State<App>,
    Extension(session): Extension<Session>,
    Query(query): Query<Reconnect>,
    body: Option<Json<Value>>,
) -> ApiResult<Response> {
    let id = session.manager()?.id;
    let force = body.is_some_and(|Json(body)| body["force"] == true);
    let jobs = app.jobs.clone();
    jobs.images.run(
        &session,
        app.shutdown.clone(),
        "optimize",
        query.reconnect,
        move |progress| async move {
            progress.send(
                json!({"type":"connected", "message":"Connected to optimization stream"})
                    .to_string(),
            );
            let result =
                crate::photos::optimize_all(&app, None, force, None, |current, total, message| {
                    let percent = (current.saturating_mul(100) / total.max(1)).min(100);
                    progress.send(
                        json!({"type":"progress","current":current,"total":total,
                "percent":percent,"message":message})
                        .to_string(),
                    );
                })
                .await;
            match result {
                Ok(count) => {
                    notify(
                        &app,
                        id,
                        "imageOptimizationComplete",
                        json!({"imagesOptimized":count}),
                    );
                    Ok(format!("Optimized {count} images"))
                }
                Err(err) => {
                    notify(
                        &app,
                        id,
                        "imageOptimizationFailed",
                        json!({"error":"Image optimization failed"}),
                    );
                    Err(err)
                }
            }
        },
    )
}

#[derive(Default)]
struct VideoCounts {
    processed: usize,
    skipped: usize,
    errors: usize,
}

impl VideoCounts {
    fn update(&mut self, line: &str) {
        if let Some((label, value)) = line.trim().split_once(':')
            && let Ok(count) = value.trim().parse()
        {
            match label {
                "Generated" | "Reprocessed" => self.processed = count,
                "Skipped" => self.skipped = count,
                "Errors" => self.errors = count,
                _ => {}
            }
        }
    }
}

fn start_video(
    app: App,
    session: Session,
    reconnect: bool,
    regenerate: bool,
) -> ApiResult<Response> {
    let id = session.manager()?.id;
    let jobs = app.jobs.clone();
    let (operation, label, success, failure) = if regenerate {
        (
            "regenerate",
            "Video playlist regeneration",
            "videoProcessingComplete",
            "videoProcessingFailed",
        )
    } else {
        (
            "reprocess",
            "Video reprocessing",
            "videoReprocessingComplete",
            "videoReprocessingFailed",
        )
    };
    jobs.video.run(
        &session,
        app.shutdown.clone(),
        operation,
        reconnect,
        move |progress| async move {
            let start = Instant::now();
            let counts = Mutex::new(VideoCounts::default());
            let log = |message: &str| {
                counts.lock().unwrap().update(message);
                progress.send(json!({"type":"stdout","message":message}).to_string());
            };
            let result = if regenerate {
                crate::video::playlists(&app, true, log).await
            } else {
                crate::video::reprocess_all(&app, log).await
            };
            let counts = counts.into_inner().unwrap();
            notify(
                &app,
                id,
                if result.is_ok() { success } else { failure },
                json!({"videoName":label,"albumName":"Galleria","error":"Video processing failed"}),
            );
            result?;
            Ok(format!(
                "{label} complete ({}s) • {} processed, {} skipped, {} failed",
                start.elapsed().as_secs(),
                counts.processed,
                counts.skipped,
                counts.errors
            ))
        },
    )
}

async fn regenerate(
    State(app): State<App>,
    Extension(session): Extension<Session>,
    Query(query): Query<Reconnect>,
) -> ApiResult<Response> {
    start_video(app, session, query.reconnect, true)
}

async fn reprocess(
    State(app): State<App>,
    Extension(session): Extension<Session>,
    Query(query): Query<Reconnect>,
) -> ApiResult<Response> {
    start_video(app, session, query.reconnect, false)
}

async fn test_gpu(
    State(app): State<App>,
    Extension(session): Extension<Session>,
) -> ApiResult<Response> {
    session.manager()?;
    let jobs = app.jobs.clone();
    jobs.gpu.run(
        &session,
        app.shutdown.clone(),
        "gpu-test",
        false,
        move |progress| async move {
            crate::video::test_gpu(&app, |message| {
                progress.send(json!({"type":"stdout","message":message}).to_string());
            })
            .await?;
            Ok("GPU diagnostic test completed".to_owned())
        },
    )
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn image_settings_do_not_allow_other_sections_or_unknown_fields() {
        let sizes = json!({
            "thumbnail":{"quality":80,"maxDimension":512,"other":"ignore"},
            "modal":{"quality":90,"maxDimension":1920},
            "download":{"quality":100,"maxDimension":4096},
            "video":{"hardwareAcceleration":true},
        });
        let patch = settings_patch(&sizes).unwrap();
        assert_eq!(settings_patch(&json!({"images": sizes})).unwrap(), patch);
        let target = &patch["environment"]["optimization"];
        assert!(target.get("video").is_none());
        assert!(target["images"]["thumbnail"].get("other").is_none());
        assert!(settings_patch(&json!({"images":{}})).is_err());
    }

    use axum::body::{Body, to_bytes};
    use axum::http::Request;
    use futures_util::StreamExt;
    use std::time::Duration;
    use tower::ServiceExt;

    fn service(app: &App, role: &str) -> Router {
        let mut session = Session::anonymous(app.clone());
        session.user = Some(crate::User {
            id: 1,
            email: "user@example.invalid".into(),
            role: role.into(),
            name: None,
            profile: json!({}),
        });
        routes().layer(Extension(session)).with_state(app.clone())
    }

    async fn fetch(router: &Router, method: &str, path: &str, body: Option<Value>) -> Response {
        let mut request = Request::builder().method(method).uri(path);
        let body = if let Some(data) = body {
            request = request.header("content-type", "application/json");
            Body::from(data.to_string())
        } else {
            Body::empty()
        };
        router
            .clone()
            .oneshot(request.body(body).unwrap())
            .await
            .unwrap()
    }

    #[tokio::test]
    async fn only_admin_can_save_valid_image_settings_and_video_settings_are_preserved() {
        let root = tempfile::tempdir().unwrap();
        let app = App::new(root.path().to_owned(), root.path().join("data")).unwrap();
        let path = "/api/image-optimization/settings";
        let manager = service(&app, "manager");
        let admin = service(&app, "admin");
        let original = app.raw_config();
        let body = json!({
            "images": {
                "thumbnail":{"quality":81,"maxDimension":512},
                "modal":{"quality":90,"maxDimension":1920},
                "download":{"quality":100,"maxDimension":4096}
            },
            "video":{"hardwareAcceleration":false},
            "concurrency":2
        });
        assert_eq!(
            fetch(&manager, "PUT", path, Some(body.clone()))
                .await
                .status(),
            StatusCode::FORBIDDEN
        );
        let mut invalid = body.clone();
        invalid["images"]["download"]["maxDimension"] = json!(16384);
        assert_eq!(
            fetch(&admin, "PUT", path, Some(invalid)).await.status(),
            StatusCode::BAD_REQUEST
        );
        assert_eq!(app.raw_config(), original);
        assert_eq!(
            fetch(&admin, "PUT", path, Some(body.clone()))
                .await
                .status(),
            StatusCode::OK
        );
        assert_eq!(
            app.raw_config()["environment"]["optimization"]["video"],
            original["environment"]["optimization"]["video"]
        );
        let settings = fetch(&manager, "GET", path, None).await;
        let result: Value =
            serde_json::from_slice(&to_bytes(settings.into_body(), 4096).await.unwrap()).unwrap();
        assert_eq!(result["images"], body["images"]);
        assert_eq!(result["concurrency"], 2);
        assert!(result.get("video").is_none());
    }

    #[tokio::test]
    async fn management_streams_enforce_roles_and_stale_reconnect_does_not_start_work() {
        let root = tempfile::tempdir().unwrap();
        let app = App::new(root.path().to_owned(), root.path().join("data")).unwrap();
        let viewer = service(&app, "viewer");
        for path in [
            "/api/optimization-stream",
            "/api/image-optimization/status",
            "/api/video-optimization/status",
        ] {
            assert_eq!(
                fetch(&viewer, "GET", path, None).await.status(),
                StatusCode::FORBIDDEN
            );
        }
        let manager = service(&app, "manager");
        for path in [
            "/api/image-optimization/optimize",
            "/api/video-optimization/reprocess",
            "/api/video-optimization/regenerate",
        ] {
            let stale = format!("{path}?reconnect=true");
            assert_eq!(
                fetch(&manager, "POST", &stale, None).await.status(),
                StatusCode::CONFLICT
            );
        }
        let stream = fetch(&manager, "GET", "/api/optimization-stream", None).await;
        assert_eq!(stream.headers()["content-type"], "text/event-stream");
        app.shutdown.cancel();
        let body =
            tokio::time::timeout(Duration::from_secs(1), to_bytes(stream.into_body(), 16384))
                .await
                .unwrap()
                .unwrap();
        assert!(
            std::str::from_utf8(&body)
                .unwrap()
                .contains("initial-state")
        );
    }

    #[tokio::test]
    async fn retry_an_unregistered_image_and_follow_its_job_on_the_upload_stream() {
        let root = tempfile::tempdir().unwrap();
        let app = App::new(root.path().to_owned(), root.path().join("data")).unwrap();
        let dir = app.data.join("photos/Example");
        std::fs::create_dir_all(&dir).unwrap();
        image::RgbImage::new(16, 16)
            .save(dir.join("Original.png"))
            .unwrap();
        app.db()
            .unwrap()
            .execute("INSERT INTO albums(name) VALUES ('Example')", [])
            .unwrap();
        let manager = service(&app, "manager");
        let mut stream = fetch(&manager, "GET", "/api/optimization-stream", None)
            .await
            .into_body()
            .into_data_stream();
        let response = fetch(
            &manager,
            "POST",
            "/api/image-optimization/retry-photo",
            Some(json!({"album":"Example","filename":"Original.png"})),
        )
        .await;
        assert_eq!(response.status(), StatusCode::ACCEPTED);
        let result: Value =
            serde_json::from_slice(&to_bytes(response.into_body(), 4096).await.unwrap()).unwrap();
        let id = result["jobId"].as_str().unwrap();
        tokio::time::timeout(Duration::from_secs(15), async {
            while let Some(packet) = stream.next().await {
                let packet = packet.unwrap();
                let line = std::str::from_utf8(&packet)
                    .unwrap()
                    .trim()
                    .strip_prefix("data: ")
                    .unwrap();
                let event: Value = serde_json::from_str(line).unwrap();
                if event["type"] == "initial-state" {
                    continue;
                }
                assert_eq!(event["jobId"], id);
                assert_ne!(event["state"], "error");
                if event["state"] == "complete" {
                    return;
                }
            }
            panic!("upload stream ended before completion");
        })
        .await
        .unwrap();
        let count: i64 = app.db().unwrap().query_row(
            "SELECT count(*) FROM image_metadata WHERE album='Example' AND filename='Original.png'",
            [],
            |row|row.get(0)
        ).unwrap();
        assert_eq!(count, 1);
        for size in ["thumbnail", "modal", "download"] {
            assert!(
                app.data
                    .join(format!("optimized/{size}/Example/Original.png"))
                    .is_file()
            );
        }
    }
}
