use super::stream::{Line, RETENTION, Subscription};
use super::*;
use futures_util::FutureExt;
use rusqlite::params;
use std::{
    collections::HashMap,
    fs::{self, Metadata},
    panic::AssertUnwindSafe,
    sync::Arc,
    time::Duration,
};
use tokio::sync::{Semaphore, broadcast};

pub(super) struct Uploads {
    jobs: Mutex<HashMap<String, Value>>,
    events: broadcast::Sender<Line>,
    images: Semaphore,
    videos: Semaphore,
}

impl Default for Uploads {
    fn default() -> Self {
        Self {
            jobs: Mutex::default(),
            events: broadcast::channel(1024).0,
            images: Semaphore::new(4),
            videos: Semaphore::new(2),
        }
    }
}

impl Uploads {
    fn subscribe(&self) -> Subscription {
        let (mut jobs, receiver) = {
            let jobs = self.jobs.lock().unwrap();
            let snapshot = jobs.values().cloned().collect::<Vec<_>>();
            (snapshot, self.events.subscribe())
        };
        // The client keeps only its latest 256 unclaimed events while upload
        // responses are in flight. Replay the newest jobs last.
        jobs.sort_unstable_by_key(|job| job["startTime"].as_i64());
        Subscription {
            snapshot: vec![json!({"type":"initial-state", "jobs":jobs}).to_string()],
            receiver,
        }
    }

    fn update(&self, job: &Upload, state: &str, progress: u8, details: Value) {
        let mut update = json!({
            "jobId":job.id,"album":job.album,"filename":job.filename,
            "startTime":job.started, "progress":progress.min(100),"state":state
        });
        if let Value::Object(fields) = details {
            update.as_object_mut().unwrap().extend(fields);
        }
        if matches!(state, "complete" | "error") {
            update["finishedAt"] = json!(chrono::Utc::now().timestamp_millis());
        }
        let mut jobs = self.jobs.lock().unwrap();
        jobs.insert(job.id.clone(), update.clone());
        update["type"] = json!("optimization-update");
        // Subscribe and publish must observe the same ordering as the map.
        let _ = self.events.send(Line::data(update.to_string()));
    }
}

struct Upload {
    id: String,
    album: String,
    filename: String,
    video: bool,
    language: Option<String>,
    started: i64,
    source: Metadata,
}

fn original(app: &App, album: &str, filename: &str) -> ApiResult<Metadata> {
    let file = crate::safe_path(&app.data, &["photos", album, filename])?;
    let metadata =
        fs::symlink_metadata(file).map_err(|_| ApiError::not_found("Media not found"))?;
    if !metadata.is_file() {
        return Err(ApiError::not_found("Media not found"));
    }
    Ok(metadata)
}

fn same_original(first: &Metadata, current: &Metadata) -> bool {
    #[cfg(unix)]
    {
        use std::os::unix::fs::MetadataExt;
        if current.ino() != first.ino() || current.dev() != first.dev() {
            return false;
        }
    }
    current.len() == first.len() && current.modified().ok() == first.modified().ok()
}

impl Upload {
    fn verify(&self, app: &App) -> ApiResult<()> {
        let metadata = original(app, &self.album, &self.filename)?;
        if !same_original(&self.source, &metadata) {
            return Err(ApiError::conflict("Media changed while processing"));
        }
        Ok(())
    }

    fn register(&self, app: &App) -> ApiResult<()> {
        self.verify(app)?;
        let db = app.db()?;
        // Retrying a failed upload should add a missing row without overwriting
        // existing title, description or sort order. Never recreate an album.
        let exists: bool = db.query_row(
            "SELECT EXISTS(SELECT 1 FROM albums WHERE name=?1)",
            [&self.album],
            |row| row.get(0),
        )?;
        if !exists {
            return Err(ApiError::not_found("Album not found"));
        }
        db.execute(
            "INSERT INTO image_metadata (album,filename,media_type)
                    VALUES (?1,?2,?3) ON CONFLICT(album,filename) DO NOTHING",
            params![
                self.album,
                self.filename,
                if self.video { "video" } else { "photo" }
            ],
        )?;
        Ok(())
    }

    async fn process(&self, app: &App) -> ApiResult<Value> {
        let queue = &app.jobs.uploads;
        let limit = if self.video {
            &queue.videos
        } else {
            &queue.images
        };
        let _permit = limit
            .acquire()
            .await
            .map_err(|_| ApiError::internal("Media queue closed"))?;
        self.verify(app)?;
        if self.video {
            crate::video::process(
                app,
                &self.album,
                &self.filename,
                |stage, percent, message| {
                    queue.update(self, stage, percent, json!({"message":message}));
                },
            )
            .await?;
        } else {
            let work = crate::photos::optimize_one(app, &self.album, &self.filename, |percent| {
                queue.update(self, "optimizing", percent, Value::Null);
            });
            tokio::time::timeout(Duration::from_secs(300), work)
                .await
                .map_err(|_| ApiError::internal("Optimization timed out"))??;
        }
        {
            let _guard = app.media_lock.lock().await;
            self.register(app)?;
        }

        let mut details = json!({});
        if let Some(language) = self.language.as_deref()
            && !self.video
        {
            let config = app.config();
            if config["ai"]["autoGenerateTitlesOnUpload"] == true
                && config["openai"]["apiKey"]
                    .as_str()
                    .is_some_and(|key| !key.trim().is_empty())
            {
                queue.update(self, "generating-title", 100, Value::Null);
                match crate::ai::generate_missing(app, &self.album, &self.filename, language).await
                {
                    Ok(Some(title)) => details["title"] = json!(title),
                    Ok(None) => {}
                    Err(_) => details["error"] = json!("AI title generation failed"),
                }
            }
        }
        if crate::static_json::generate(app).await.is_err() {
            tracing::warn!("Could not refresh static gallery after upload");
        }
        Ok(details)
    }
}

fn queue(
    app: &App,
    album: &str,
    filename: &str,
    video: bool,
    language: Option<String>,
) -> ApiResult<String> {
    let source = original(app, album, filename)?;
    let id = format!("{album}/{filename}:{}", uuid::Uuid::new_v4());
    let job = Upload {
        id: id.clone(),
        album: album.to_owned(),
        filename: filename.to_owned(),
        video,
        language,
        source,
        started: chrono::Utc::now().timestamp_millis(),
    };
    let worker = app.clone();
    worker.jobs.uploads.update(&job, "queued", 0, Value::Null);
    tokio::spawn(async move {
        match AssertUnwindSafe(job.process(&worker)).catch_unwind().await {
            Ok(Ok(details)) => worker.jobs.uploads.update(&job, "complete", 100, details),
            Ok(Err(_)) | Err(_) => {
                let reason = if job.video {
                    "Video processing failed"
                } else {
                    "Optimization failed"
                };
                tracing::warn!("Media job failed");
                worker
                    .jobs
                    .uploads
                    .update(&job, "error", 0, json!({"error":reason}));
            }
        }
        // Keep terminal records available for reconnects, measured from
        // completion (not submission, since a transcode may take hours).
        let weak = Arc::downgrade(&worker.jobs);
        drop(worker);
        let id = job.id.clone();
        drop(job);
        tokio::time::sleep(RETENTION).await;
        if let Some(jobs) = weak.upgrade() {
            jobs.uploads.jobs.lock().unwrap().remove(&id);
        }
    });
    Ok(id)
}

pub fn queue_upload(
    app: &App,
    album: &str,
    filename: &str,
    video: bool,
    language: &str,
) -> ApiResult<String> {
    queue(app, album, filename, video, Some(language.to_owned()))
}

pub(super) async fn retry(
    State(app): State<App>,
    Extension(session): Extension<Session>,
    Json(body): Json<Value>,
) -> ApiResult<Response> {
    session.manager()?;
    let album = body["album"].as_str().unwrap_or_default();
    let filename = body["filename"].as_str().unwrap_or_default();
    if !crate::albums::valid_album(album)
        || !crate::valid_name(filename)
        || !crate::photos::is_image(filename)
    {
        return Err(ApiError::bad("Valid album and filename are required"));
    }
    let _guard = app.media_lock.lock().await;
    if !app.db()?.query_row(
        "SELECT EXISTS(SELECT 1 FROM albums WHERE name=?1)",
        [album],
        |r| r.get::<_, bool>(0),
    )? {
        return Err(ApiError::not_found("Photo not found"));
    }
    let id = queue(&app, album, filename, false, None)?;
    Ok((
        StatusCode::ACCEPTED,
        Json(json!({"success":true,"jobId":id,"message":"Photo optimization queued"})),
    )
        .into_response())
}

pub(super) async fn stream(
    State(app): State<App>,
    Extension(session): Extension<Session>,
) -> ApiResult<Response> {
    session.manager()?;
    Ok(app
        .jobs
        .uploads
        .subscribe()
        .response(&session, app.shutdown.clone()))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn upload(root: &std::path::Path) -> Upload {
        Upload {
            album: "Example".into(),
            filename: "Image.png".into(),
            id: "unique".into(),
            started: 123,
            language: None,
            video: false,
            source: fs::metadata(root).unwrap(),
        }
    }

    #[test]
    fn snapshots_include_empty_state_then_live_results_and_completed_jobs() {
        let root = tempfile::tempdir().unwrap();
        let queue = Uploads::default();
        let job = upload(root.path());
        let mut sub = queue.subscribe();
        assert_eq!(
            serde_json::from_str::<Value>(&sub.snapshot[0]).unwrap(),
            json!({"type":"initial-state","jobs":[]})
        );
        queue.update(&job, "optimizing", 33, Value::Null);
        queue.update(&job, "complete", 100, json!({"title":"Hello"}));
        let first: Value = serde_json::from_str(&sub.receiver.try_recv().unwrap().text).unwrap();
        assert_eq!(first["type"], "optimization-update");
        assert_eq!(first["progress"], 33);
        let replay: Value = serde_json::from_str(&queue.subscribe().snapshot[0]).unwrap();
        let item = &replay["jobs"][0];
        assert_eq!(item["state"], "complete");
        assert_eq!(item["jobId"], job.id);
        assert_eq!(item["title"], "Hello");
        assert!(item["finishedAt"].is_number());
    }

    #[test]
    fn changed_upload_cannot_register_metadata_or_overwrite_existing_titles() {
        let root = tempfile::tempdir().unwrap();
        let data = root.path().join("data");
        let dir = data.join("photos/Example");
        fs::create_dir_all(&dir).unwrap();
        let file = dir.join("Image.png");
        fs::write(&file, b"old").unwrap();
        let app = App::new(root.path().to_owned(), data).unwrap();
        let db = app.db().unwrap();
        db.execute("INSERT INTO albums(name) VALUES ('Example')", [])
            .unwrap();
        let first = upload(&file);
        fs::write(&file, b"replacement").unwrap();
        assert!(first.register(&app).is_err());
        let retry = upload(&file);
        retry.register(&app).unwrap();
        db.execute("UPDATE image_metadata SET title='Existing'", [])
            .unwrap();
        retry.register(&app).unwrap();
        let title: String = db
            .query_row("SELECT title FROM image_metadata", [], |r| r.get(0))
            .unwrap();
        assert_eq!(title, "Existing");
        fs::remove_file(&file).unwrap();
        assert!(retry.register(&app).is_err());
    }
}
