//! Background notification jobs. SQLite remains authoritative across restarts,
//! revocations, album renames and clock changes.
use crate::{ApiError, ApiResult, App, notify, safe_path};
use axum::{
    body::Body,
    http::{StatusCode, header::CONTENT_LENGTH},
    response::Response,
};
use chrono::Utc;
use futures_util::StreamExt;
use rusqlite::{Connection, OptionalExtension};
use serde_json::json;
use std::{fs, io::Write, time::Duration};
use tokio::{sync::Notify, time::sleep};

#[cfg(test)]
mod tests;

const HOUR: Duration = Duration::from_secs(3600);
const DAY: Duration = Duration::from_secs(24 * 3600);
const RETRY: Duration = Duration::from_secs(60);
const VERSION: &str = env!("CARGO_PKG_VERSION");
const MILESTONES: &[i64] = &[
    100, 1_000, 5_000, 10_000, 15_000, 20_000, 25_000, 30_000, 35_000, 40_000, 45_000, 50_000,
    55_000, 60_000, 65_000, 70_000, 75_000, 80_000, 85_000, 90_000, 95_000, 100_000, 150_000,
    200_000, 250_000, 300_000, 400_000, 500_000, 1_000_000,
];

// A single scheduler handles all shares, with a buffered wake-up if a link
// changes while we are processing another one.
static SHARES_CHANGED: Notify = Notify::const_new();

pub fn shares_changed() {
    SHARES_CHANGED.notify_one();
}

pub fn start(app: App) {
    tokio::spawn(async move {
        app.shutdown.run_until_cancelled(run_jobs(&app)).await;
    });
}

async fn run_jobs(app: &App) {
    // First-run setup can complete without a process restart.
    while !app.configured() {
        sleep(Duration::from_secs(1)).await;
    }
    let hourly = async {
        loop {
            if update_milestones(app).await.is_err() {
                tracing::warn!("Album milestone check failed");
            }
            sleep(HOUR).await;
        }
    };
    let daily = async {
        loop {
            if notify::cleanup(app).is_err() {
                tracing::warn!("Push subscription cleanup failed");
            }
            if monitor_disk_space(app).await.is_err() {
                tracing::warn!("Gallery storage check failed");
            }
            sleep(DAY).await;
        }
    };
    let version = async {
        if record_version(app).await.is_err() {
            tracing::warn!("Gallery version check failed");
        }
    };
    // All jobs share a shutdown signal, without leaving detached periodic tasks.
    tokio::join!(hourly, daily, version, run_expiries(app));
}

/// Called only for GET /optimized/download/{album}/{filename}. The response
/// status and the bytes streamed must agree before an admin is notified.
pub fn track_download(app: &App, album: &str, filename: &str, response: Response) -> Response {
    let app = app.clone();
    let details = json!({"albumName": album, "filename": filename});
    on_download_complete(response, move || {
        tokio::spawn(async move {
            if notify::send(&app, "photoDownloaded", details)
                .await
                .is_err()
            {
                tracing::warn!("Download notification failed");
            }
        });
    })
}

fn on_download_complete(response: Response, completed: impl FnOnce() + Send + 'static) -> Response {
    if response.status() != StatusCode::OK {
        return response;
    }
    let Some(size) = response
        .headers()
        .get(CONTENT_LENGTH)
        .and_then(|header| header.to_str().ok())
        .and_then(|s| s.parse::<u64>().ok())
    else {
        return response;
    };

    response.map(move |body| {
        let mut completed = Some(completed);
        let mut bytes = 0u64;
        Body::from_stream(body.into_data_stream().inspect(move |chunk| {
            match chunk {
                Ok(data) => {
                    bytes = bytes.saturating_add(data.len() as u64);
                    // Hyper can stop polling once Content-Length is satisfied.
                    if bytes == size
                        && let Some(callback) = completed.take()
                    {
                        callback();
                    }
                }
                Err(_) => completed = None,
            }
        }))
    })
}

fn milestone_label(milestone: i64) -> String {
    let mut label = milestone.to_string();
    for index in (1..label.len()).rev().skip(2).step_by(3) {
        label.insert(index, ',');
    }
    label
}

fn pending_milestones(db: &Connection) -> ApiResult<Vec<(i64, String, i64, i64)>> {
    let mut query = db.prepare(
        "SELECT albums.id, counts.album, counts.view_count, counts.last_milestone
         FROM album_view_counts AS counts JOIN albums ON albums.name = counts.album
         WHERE counts.view_count >= 100 AND counts.view_count > counts.last_milestone
         ORDER BY counts.view_count DESC",
    )?;
    Ok(query
        .query_map([], |row| {
            Ok((row.get(0)?, row.get(1)?, row.get(2)?, row.get(3)?))
        })?
        .collect::<rusqlite::Result<_>>()?)
}

pub async fn check_milestones(app: &App) -> ApiResult<()> {
    let count = update_milestones(app).await?;
    println!("Album milestones reached: {count}");
    Ok(())
}

async fn update_milestones(app: &App) -> ApiResult<usize> {
    let mut count = 0;
    let albums = pending_milestones(&app.db()?)?;
    let mut failures = 0;
    for (id, album, views, last) in albums {
        for &milestone in MILESTONES.iter().filter(|&&n| n > last && n <= views) {
            let details = json!({"albumName": album, "milestone": milestone_label(milestone)});
            if notify::send(app, "albumViewMilestone", details)
                .await
                .is_err()
            {
                // Do not advance past a failed notification. Other albums can continue.
                failures += 1;
                break;
            }
            // Track the original album across renames, never a replacement of the same name.
            let changed = app.db()?.execute(
                "UPDATE album_view_counts SET last_milestone = ?1, updated_at = CURRENT_TIMESTAMP
                 WHERE album = (SELECT name FROM albums WHERE id = ?2)
                 AND last_milestone < ?1 AND view_count >= ?1",
                (milestone, id),
            )?;
            if changed == 0 {
                break;
            }
            count += 1;
        }
    }
    if failures > 0 {
        return Err(ApiError::internal(
            "Some album milestone notifications failed",
        ));
    }
    Ok(count)
}

/// Read only unnotified links with valid expirations. SQLite also understands
/// historic timestamps with a space separator, a UTC offset or no milliseconds.
fn expiry_plan(db: &Connection, now: i64) -> ApiResult<(Vec<i64>, i64)> {
    let mut due = Vec::new();
    let mut next = now + HOUR.as_millis() as i64;
    let mut query = db.prepare(
        "SELECT id, CAST(round(unixepoch(expires_at, 'subsec') * 1000) AS INTEGER)
         FROM share_links WHERE notified = 0 AND expires_at IS NOT NULL",
    )?;
    let mut rows = query.query([])?;
    while let Some(row) = rows.next()? {
        if let Some(expires) = row.get::<_, Option<i64>>(1)? {
            if expires <= now {
                due.push(row.get(0)?);
            } else {
                next = next.min(expires);
            }
        }
    }
    Ok((due, next))
}

async fn deliver_expiry<F: Future<Output = ApiResult<()>>>(
    app: &App,
    id: i64,
    send: impl FnOnce(String) -> F,
) -> ApiResult<()> {
    // Re-read just before sending. A pending link may have been revoked,
    // extended or moved by the time earlier notifications have completed.
    let link: Option<(String, String)> = app
        .db()?
        .query_row(
            "SELECT album, expires_at FROM share_links WHERE id = ?1 AND notified = 0
         AND unixepoch(expires_at, 'subsec') <= unixepoch('now', 'subsec')",
            [id],
            |row| Ok((row.get(0)?, row.get(1)?)),
        )
        .optional()?;
    if let Some((album, expiry)) = link {
        send(album).await?;
        app.db()?.execute(
            "UPDATE share_links SET notified = 1 WHERE id = ?1 AND expires_at = ?2 AND notified = 0",
            (id, expiry),
        )?;
    }
    Ok(())
}

async fn check_expiries(app: &App) -> ApiResult<Duration> {
    let (due, next) = expiry_plan(&app.db()?, Utc::now().timestamp_millis())?;
    let mut retry = false;
    for id in due {
        let result = deliver_expiry(app, id, |album| {
            notify::send(app, "shareLinkExpired", json!({"albumName": album}))
        })
        .await;
        if result.is_err() {
            retry = true;
            tracing::warn!(id, "Share expiry notification failed, will retry");
        }
    }
    let delay = Duration::from_millis((next - Utc::now().timestamp_millis()).max(0) as u64);
    Ok(delay.min(if retry { RETRY } else { HOUR }))
}

async fn run_expiries(app: &App) {
    loop {
        let delay = check_expiries(app).await.unwrap_or_else(|_| {
            tracing::warn!("Could not load share expirations");
            RETRY
        });
        tokio::select! {
            _ = sleep(delay) => {},
            _ = SHARES_CHANGED.notified() => {},
        }
    }
}

fn storage_summary(available: u64, total: u64) -> ApiResult<(u64, String)> {
    if total == 0 {
        return Err(ApiError::internal("Gallery volume size is unavailable"));
    }
    let percent = (u128::from(available) * 100 / u128::from(total)) as u64;
    Ok((
        percent,
        format!("{:.2} GiB", available as f64 / (1u64 << 30) as f64),
    ))
}

pub async fn check_disk_space(app: &App) -> ApiResult<()> {
    let (percent, available) = monitor_disk_space(app).await?;
    println!("Gallery storage remaining: {percent}% ({available})");
    Ok(())
}

async fn monitor_disk_space(app: &App) -> ApiResult<(u64, String)> {
    let data = app.data.clone();
    let stats = tokio::task::spawn_blocking(move || fs2::statvfs(data.as_path())).await??;
    let (percent, available) = storage_summary(stats.available_space(), stats.total_space())?;
    tracing::info!(percent, available, "Gallery storage remaining");
    if percent <= 10 {
        notify::send(
            app,
            "lowDiskSpace",
            json!({
                "availablePercent": percent, "available": available
            }),
        )
        .await?;
    }
    Ok((percent, available))
}

pub async fn check_version(app: &App) -> ApiResult<()> {
    record_version(app).await?;
    println!("Current version: {VERSION}");
    Ok(())
}

async fn record_version(app: &App) -> ApiResult<()> {
    let file = safe_path(&app.data, &[".last-version"])?;
    let previous = match fs::read_to_string(&file) {
        Ok(value) => value,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => String::new(),
        Err(error) => return Err(error.into()),
    };
    tracing::info!(version = VERSION, "Current gallery version");
    if previous.trim() == VERSION {
        return Ok(());
    }
    if !previous.trim().is_empty() {
        notify::send(app, "versionUpdate", json!({"version": VERSION})).await?;
    }
    let mut next = tempfile::NamedTempFile::new_in(app.data.as_path())?;
    next.write_all(VERSION.as_bytes())?;
    next.as_file().sync_all()?;
    next.persist(file).map_err(|error| error.error)?;
    Ok(())
}
