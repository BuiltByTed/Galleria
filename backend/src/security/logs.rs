//! A bounded tracing sink shared by stderr and independent, authenticated SSE viewers.
use crate::{ApiResult, Session, random_hex};
use axum::{
    Extension,
    http::header,
    response::{
        Html, IntoResponse, Response, Sse,
        sse::{Event, KeepAlive},
    },
};
use regex::Regex;
use serde_json::json;
use std::{
    collections::VecDeque,
    convert::Infallible,
    io::{self, Write},
    sync::{LazyLock, Mutex},
    time::Duration,
};
use tokio::sync::broadcast::{self, error::RecvError};

const HISTORY: usize = 100;
const LINE_BYTES: usize = 4096;
const PAGE: &str = include_str!("../../public/logs.html");

struct Feed {
    recent: Mutex<VecDeque<String>>,
    sender: broadcast::Sender<String>,
}
impl Feed {
    fn new() -> Self {
        Self {
            recent: Mutex::new(VecDeque::with_capacity(HISTORY)),
            sender: broadcast::channel(HISTORY).0,
        }
    }
    fn record(&self, line: String) {
        let mut history = self.recent.lock().unwrap_or_else(|e| e.into_inner());
        if history.len() == HISTORY {
            history.pop_front();
        }
        history.push_back(line.clone());
        let _ = self.sender.send(line);
    }
    fn subscribe(&self) -> (Vec<String>, broadcast::Receiver<String>) {
        // Take the snapshot and subscribe atomically to avoid duplicate or missing lines.
        let history = self.recent.lock().unwrap_or_else(|e| e.into_inner());
        (history.iter().cloned().collect(), self.sender.subscribe())
    }
}

static FEED: LazyLock<Feed> = LazyLock::new(Feed::new);

fn redact(input: &str) -> String {
    static RULES: LazyLock<Vec<(Regex, &'static str)>> = LazyLock::new(|| {
        [
            (r"(?i)(\b(?:cookies?|set-cookie|session id|authorization)\s*[:=]\s*).+", "${1}[redacted]"),
            (r#"(?i)("[^"]*(?:pass|password|token|secret|private[_-]?key|api[_-]?key|session[_-]?id|backup[_-]?codes?|otp|email)"\s*:\s*)"(?:[^"\\]|\\.)*""#, "${1}\"[redacted]\""),
            (r"(?i)(https?://)[^/\s@]+@", "${1}[redacted]@"),
            (r"(?i)\b[a-z0-9._%+-]+@[a-z0-9.-]+\.[a-z]{2,}\b", "[redacted]"),
            (r#"(?i)(\b(?:pass|\w*password|\w*secret|\w*token|\w*private[_-]?key|api[_-]?key|session[_-]?id|backup[_-]?codes?|otp|email)\s*[:=]\s*)(?:"(?:[^"\\]|\\.)*"|[^,;\s]+)"#, "${1}[redacted]"),
            (r"(?i)(/(?:shared|invite|reset-password|password-reset|share-links/validate)/)[^\s/?#]+", "${1}[redacted]"),
            (r"(?i)([?&](?:[^\s=&]*(?:token|password|secret|key)|code|state)=)[^\s&#]+", "${1}[redacted]"),
            (r"(?i)\b(Basic|Bearer)\s+[^\s,]+", "${1} [redacted]"),
        ].into_iter().map(|(pattern,sub)|(Regex::new(pattern).expect("static log filter"),sub)).collect()
    });
    let mut line = input.trim().replace(char::is_control, " ");
    for (pattern, replacement) in RULES.iter() {
        if pattern.is_match(&line) {
            line = pattern.replace_all(&line, *replacement).into_owned();
        }
    }
    for level in ["ERROR", "WARN", "INFO", "DEBUG", "TRACE"] {
        if let Some(pos) = line.find(&format!(" {level} ")) {
            line.replace_range(pos + 1..pos + 1 + level.len(), &format!("[{level}]"));
            break;
        }
    }
    line
}

#[derive(Default)]
pub struct LogWriter {
    bytes: Vec<u8>,
    overflow: bool,
}

pub fn log_writer() -> LogWriter {
    LogWriter::default()
}

impl Write for LogWriter {
    fn write(&mut self, bytes: &[u8]) -> io::Result<usize> {
        if bytes.len() + self.bytes.len() > LINE_BYTES {
            self.overflow = true;
        } else if !self.overflow {
            self.bytes.extend_from_slice(bytes);
        }
        Ok(bytes.len())
    }
    fn flush(&mut self) -> io::Result<()> {
        if self.bytes.is_empty() && !self.overflow {
            return Ok(());
        }
        // Never expose a truncated secret when its closing delimiter was dropped.
        let line = if self.overflow {
            "[oversized log record omitted]".to_owned()
        } else {
            redact(&String::from_utf8_lossy(&self.bytes))
        };
        self.bytes.clear();
        self.overflow = false;
        if !line.is_empty() {
            // Keep timestamps compatible with the log viewer's local-time formatter.
            static TIMESTAMP: LazyLock<Regex> = LazyLock::new(|| {
                Regex::new(r"^(\d{4}-\d\d-\d\d)T(\d\d:\d\d:\d\d)(?:\.\d+)?Z")
                    .expect("static timestamp")
            });
            FEED.record(TIMESTAMP.replace(&line, "${1} ${2} +00:00:").into_owned());
            writeln!(io::stderr().lock(), "{line}")?;
        }
        Ok(())
    }
}
impl Drop for LogWriter {
    fn drop(&mut self) {
        let _ = self.flush();
    }
}

fn render_page(nonce: &str) -> Response {
    let csp = format!(
        "default-src 'none'; base-uri 'none'; frame-ancestors 'none'; form-action 'none'; connect-src 'self'; script-src 'nonce-{nonce}'; style-src 'nonce-{nonce}'"
    );
    let html = PAGE
        .replace("<script>", &format!("<script nonce=\"{nonce}\">"))
        .replace("<style>", &format!("<style nonce=\"{nonce}\">"));
    ([(header::CONTENT_SECURITY_POLICY, csp)], Html(html)).into_response()
}

pub(super) async fn page(Extension(session): Extension<Session>) -> ApiResult<Response> {
    session.admin()?;
    Ok(render_page(&random_hex(24)))
}

pub(super) async fn stream(Extension(session): Extension<Session>) -> ApiResult<Response> {
    session.admin()?;
    let (recent, mut receiver) = FEED.subscribe();
    let events = async_stream::stream! {
        let mut recheck=tokio::time::interval(Duration::from_secs(30));
        recheck.tick().await;
        let renew=tokio::time::sleep(Duration::from_secs(300));
        tokio::pin!(renew);
        yield Ok::<_,Infallible>(Event::default().data(json!({"type":"init","logs":recent}).to_string()));
        loop {
            tokio::select! {
                biased;
                _=&mut renew => break,
                _=recheck.tick()=>{
                    let check=session.clone();
                    if !tokio::task::spawn_blocking(move || check.active_admin()).await.unwrap_or(false) { break; }
                },
                item=receiver.recv()=> {
                    let data=match item {
                        Ok(line)=>json!({"type":"log","line":line}),
                        Err(RecvError::Closed)=>break,
                        Err(RecvError::Lagged(_))=>{
                            let (recent, rx)=FEED.subscribe();
                            receiver=rx;
                            json!({"type":"init","logs":recent})
                        }
                    };
                    yield Ok(Event::default().data(data.to_string()));
                }
            }
        }
    };
    let sse = Sse::new(events).keep_alive(KeepAlive::new().interval(Duration::from_secs(25)));
    Ok((
        [
            ("cache-control", "private, no-store"),
            ("x-accel-buffering", "no"),
        ],
        sse,
    )
        .into_response())
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn filter_protects_credentials_and_opaque_urls() {
        for record in [
            "abc INFO authorization: Bearer sensitive",
            "a INFO URL https://user:sensitive@test.local/invite/sensitive?code=sensitive&state=sensitive",
            "cookie: id=sensitive",
            "session_id=sensitive",
            "password=\"sensitive data\"",
            r#"{"clientSecret":"sensitive","vapidPrivateKey":"sensitive","password":"a\"sensitive"}"#,
            "/api/share-links/validate/sensitive",
            "GET /shared/sensitive",
            "GET /api/auth-extended/password-reset/sensitive/complete",
            "token=sensitive\nsecret=sensitive",
            "Bearer sensitive",
            "Message to sensitive@example.org",
        ] {
            let line = redact(record);
            assert!(!line.contains("sensitive"), "{line}");
            assert!(!line.contains('\n'));
        }
        assert_eq!(
            redact("2026-01-01 WARN request failed\n"),
            "2026-01-01 [WARN] request failed"
        );
    }
    #[test]
    fn independent_subscribers_see_bounded_history_and_live_lines() {
        let feed = Feed::new();
        for i in 0..150 {
            feed.record(i.to_string());
        }
        let (history, mut first) = feed.subscribe();
        assert_eq!(history.len(), 100);
        assert_eq!(history[0], "50");
        assert!(first.try_recv().is_err());
        let (_, mut second) = feed.subscribe();
        feed.record("live".into());
        assert_eq!(first.try_recv().unwrap(), "live");
        assert_eq!(second.try_recv().unwrap(), "live");
    }
    #[tokio::test]
    async fn log_page_binds_script_and_styles_to_its_nonce() {
        let page = render_page("random123");
        assert!(
            page.headers()[header::CONTENT_SECURITY_POLICY]
                .to_str()
                .unwrap()
                .contains("script-src 'nonce-random123'")
        );
        let body = axum::body::to_bytes(page.into_body(), 65536).await.unwrap();
        let text = std::str::from_utf8(&body).unwrap();
        assert!(text.contains("<script nonce=\"random123\">"));
        assert!(text.contains("<style nonce=\"random123\">"));
        assert!(!text.contains("<script>"));
    }
}
