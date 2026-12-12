//! A stream starts with an atomic snapshot, followed by bounded live updates.
//! Never retain an HTTP response or unbounded output in a long-running worker.
use super::*;
use axum::response::sse::{Event, Sse};
use futures_util::FutureExt;
use std::{
    collections::VecDeque,
    convert::Infallible,
    panic::AssertUnwindSafe,
    sync::{Arc, Mutex},
    time::{Duration, Instant},
};
use tokio::sync::{Notify, broadcast};
use tokio_util::sync::CancellationToken;

const HISTORY: usize = 256;
pub(super) const RETENTION: Duration = Duration::from_secs(300);

#[derive(Clone)]
pub(super) struct Line {
    pub text: String,
    last: bool,
}

impl Line {
    pub fn data(text: String) -> Self {
        Self { text, last: false }
    }
}

pub(super) struct Subscription {
    pub snapshot: Vec<String>,
    pub receiver: broadcast::Receiver<Line>,
}

impl Subscription {
    pub fn response(self, session: &Session, shutdown: CancellationToken) -> Response {
        let session = session.clone();
        let mut receiver = self.receiver;
        let events = async_stream::stream! {
            for msg in self.snapshot {
                yield Ok::<_, Infallible>(Event::default().data(msg));
            }
            let mut heartbeat = tokio::time::interval(Duration::from_secs(30));
            heartbeat.tick().await;
            loop {
                tokio::select! {
                    biased;
                    _ = shutdown.cancelled() => break,
                    _ = heartbeat.tick() => {
                        let check = session.clone();
                        if !tokio::task::spawn_blocking(move || check.active_manager()).await.unwrap_or(false) {
                            break;
                        }
                        yield Ok(Event::default().comment("heartbeat"));
                    }
                    message = receiver.recv() => {
                        // Close lagging streams rather than silently skipping events.
                        // EventSource will reconnect and receive a fresh snapshot.
                        let Ok(line) = message else { break };
                        yield Ok(Event::default().data(line.text));
                        if line.last { break; }
                    }
                }
            }
        };
        (
            [
                ("cache-control", "no-store, no-transform"),
                ("x-accel-buffering", "no"),
            ],
            Sse::new(events),
        )
            .into_response()
    }
}

#[derive(Default)]
struct History {
    lines: VecDeque<String>,
    finished: Option<Instant>,
}

struct Batch {
    operation: &'static str,
    history: Mutex<History>,
    events: broadcast::Sender<Line>,
    cancel: Notify,
}

/// A writer belongs to one run. Late updates can never enter another run.
#[derive(Clone)]
pub struct Progress(Arc<Batch>);

impl Progress {
    fn new(operation: &'static str) -> Self {
        Self(Arc::new(Batch {
            operation,
            history: Mutex::default(),
            events: broadcast::channel(1024).0,
            cancel: Notify::new(),
        }))
    }

    pub fn send(&self, text: impl Into<String>) {
        self.publish(Line::data(text.into()));
    }

    fn publish(&self, mut line: Line) -> bool {
        let mut history = self.0.history.lock().unwrap();
        if history.finished.is_some() {
            return false;
        }
        if line.last {
            history.finished = Some(Instant::now());
        }
        if line.text.len() > 16_384 {
            line.text = "Output line exceeded maximum size".into();
        }
        if history.lines.len() == HISTORY {
            history.lines.pop_front();
        }
        history.lines.push_back(line.text.clone());
        let _ = self.0.events.send(line);
        true
    }

    fn subscribe(&self) -> Option<Subscription> {
        let history = self.0.history.lock().unwrap();
        if history.finished.is_some() {
            return None;
        }
        Some(Subscription {
            snapshot: history.lines.iter().cloned().collect(),
            receiver: self.0.events.subscribe(),
        })
    }

    fn finish(&self, success: bool, message: &str) {
        let text = match (self.0.operation, success) {
            ("generate", true) => "__COMPLETE__".to_owned(),
            ("generate", false) => format!("__ERROR__ {message}"),
            _ => json!({
                "type": "complete",
                "message": message,
                "exitCode": if success { 0 } else { 1 },
            })
            .to_string(),
        };
        self.publish(Line { text, last: true });
    }

    fn stop(&self) -> bool {
        let message = "Job stopped by user";
        let text = if self.0.operation == "generate" {
            format!("__ERROR__ {message}")
        } else {
            json!({"type":"error", "message": message}).to_string()
        };
        if !self.publish(Line { text, last: true }) {
            return false;
        }
        // A stored permit also cancels a job that has not started polling yet.
        self.0.cancel.notify_one();
        true
    }
}

#[derive(Default)]
pub(super) struct Runner(Mutex<Option<Progress>>);

impl Runner {
    pub fn status(&self) -> Response {
        let mut slot = self.0.lock().unwrap();
        if let Some(job) = slot.as_ref() {
            let history = job.0.history.lock().unwrap();
            if history
                .finished
                .is_none_or(|time| time.elapsed() < RETENTION)
            {
                return (
                    [("cache-control", "no-store")],
                    Json(json!({
                        "running":history.finished.is_none(),
                        "isComplete":history.finished.is_some(),
                        "operation":job.0.operation,
                        "output":history.lines,
                    })),
                )
                    .into_response();
            }
        }
        *slot = None;
        (
            [("cache-control", "no-store")],
            Json(json!({"running": false})),
        )
            .into_response()
    }

    pub fn stop(&self) -> Response {
        let success = self.0.lock().unwrap().as_ref().is_some_and(Progress::stop);
        Json(json!({
            "success": success,
            "message": if success { "Job stopped successfully" } else { "No running job to stop" },
        }))
        .into_response()
    }

    pub fn run<F, Fut>(
        &self,
        session: &Session,
        shutdown: CancellationToken,
        operation: &'static str,
        reconnect: bool,
        run: F,
    ) -> ApiResult<Response>
    where
        F: FnOnce(Progress) -> Fut,
        Fut: Future<Output = ApiResult<String>> + Send + 'static,
    {
        let subscription = self.start(operation, reconnect, run)?;
        Ok(subscription.response(session, shutdown))
    }

    fn start<F, Fut>(
        &self,
        operation: &'static str,
        reconnect: bool,
        run: F,
    ) -> ApiResult<Subscription>
    where
        F: FnOnce(Progress) -> Fut,
        Fut: Future<Output = ApiResult<String>> + Send + 'static,
    {
        let mut slot = self.0.lock().unwrap();
        if let Some(job) = slot.as_ref()
            && let Some(stream) = job.subscribe()
        {
            if job.0.operation != operation {
                return Err(ApiError::conflict("Another operation is in progress"));
            }
            return Ok(stream);
        }
        if reconnect {
            return Err(ApiError::conflict("Job is no longer running"));
        }

        let job = Progress::new(operation);
        let stream = job.subscribe().unwrap();
        let work = run(job.clone());
        *slot = Some(job.clone());
        drop(slot);
        tokio::spawn(async move {
            tokio::select! {
                biased;
                _ = job.0.cancel.notified() => (),
                _ = job.0.events.closed(), if operation == "gpu-test" => { job.stop(); }
                result = AssertUnwindSafe(work).catch_unwind() => {
                    match result {
                        Ok(Ok(message)) => job.finish(true, &message),
                        Ok(Err(_)) | Err(_) => {
                            tracing::warn!(operation, "Media job failed");
                            let reason = match operation {
                                "generate" => "AI title generation failed",
                                "optimize" => "Image optimization failed",
                                "gpu-test" => "GPU diagnostic test completed with errors",
                                "regenerate" => "Video playlist regeneration failed",
                                _ => "Video reprocessing failed",
                            };
                            job.finish(false, reason);
                        }
                    }
                }
            }
        });
        Ok(stream)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn bounded_snapshot_and_terminal_update_are_consistent() {
        let batch = Progress::new("generate");
        for i in 0..500 {
            batch.send(i.to_string());
        }
        let mut sub = batch.subscribe().unwrap();
        assert_eq!(sub.snapshot.len(), HISTORY);
        assert_eq!(sub.snapshot[0], "244");
        batch.send("TITLE_UPDATE:{}");
        batch.finish(true, "done");
        batch.send("stale");
        assert_eq!(sub.receiver.try_recv().unwrap().text, "TITLE_UPDATE:{}");
        let terminal = sub.receiver.try_recv().unwrap();
        assert_eq!(terminal.text, "__COMPLETE__");
        assert!(terminal.last);
        assert!(sub.receiver.try_recv().is_err());
        assert!(!batch.stop());
    }

    #[tokio::test]
    async fn gpu_diagnostic_cancels_only_after_the_last_client_disconnects() {
        let runner = Runner::default();
        let pending = |_| std::future::pending::<ApiResult<String>>();
        let first = runner.start("gpu-test", false, pending).unwrap();
        let second = runner.start("gpu-test", false, pending).unwrap();
        let job = runner.0.lock().unwrap().clone().unwrap();
        drop(first);
        tokio::task::yield_now().await;
        assert!(job.0.history.lock().unwrap().finished.is_none());
        drop(second);
        tokio::time::timeout(Duration::from_secs(2), async {
            while job.0.history.lock().unwrap().finished.is_none() {
                tokio::task::yield_now().await;
            }
        })
        .await
        .unwrap();
        assert!(!job.stop());
    }

    #[tokio::test]
    async fn reconnect_does_not_relaunch_work_and_stop_ends_only_the_old_stream() {
        let runner = Runner::default();
        let pending = |_| std::future::pending::<ApiResult<String>>();
        assert!(runner.start("reprocess", true, pending).is_err());
        let mut first = runner.start("reprocess", false, pending).unwrap();
        let mut second = runner
            .start("reprocess", true, |_| async {
                panic!("should attach rather than spawn")
            })
            .unwrap();
        assert!(runner.start("regenerate", false, pending).is_err());
        runner.stop();
        let mut fresh = runner
            .start("regenerate", false, |_| async { Ok("done".to_owned()) })
            .unwrap();
        for stream in [&mut first, &mut second] {
            let last = stream.receiver.try_recv().unwrap();
            assert!(last.last);
            assert!(last.text.contains("stopped by user"));
        }
        let done = fresh.receiver.recv().await.unwrap();
        assert!(done.last);
        assert_eq!(
            serde_json::from_str::<Value>(&done.text).unwrap()["exitCode"],
            0
        );
        assert!(runner.start("regenerate", true, pending).is_err());
    }
}
