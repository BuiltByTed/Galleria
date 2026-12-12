use super::*;
use axum::body::{Bytes, to_bytes};
use futures_util::stream;
use std::sync::{
    Arc,
    atomic::{AtomicUsize, Ordering},
};
use tempfile::TempDir;

fn fixture() -> (TempDir, App) {
    let dir = tempfile::tempdir().unwrap();
    let root = std::path::Path::new(env!("CARGO_MANIFEST_DIR"))
        .parent()
        .unwrap();
    let app = App::new(root.to_owned(), dir.path().to_owned()).unwrap();
    app.db()
        .unwrap()
        .execute("INSERT INTO albums(name) VALUES ('Trip')", [])
        .unwrap();
    (dir, app)
}

#[tokio::test]
async fn download_notifications_require_a_complete_successful_body() {
    let sent = Arc::new(AtomicUsize::new(0));
    let response = |status, length: usize| {
        let body = Body::from_stream(stream::iter([
            Ok::<_, std::io::Error>(Bytes::from_static(b"abc")),
            Ok(Bytes::from_static(b"def")),
        ]));
        let mut response = Response::new(body);
        *response.status_mut() = status;
        response.headers_mut().insert(CONTENT_LENGTH, length.into());
        let counter = sent.clone();
        on_download_complete(response, move || {
            counter.fetch_add(1, Ordering::SeqCst);
        })
    };
    let mut aborted = response(StatusCode::OK, 6).into_body().into_data_stream();
    assert_eq!(aborted.next().await.unwrap().unwrap(), "abc");
    drop(aborted);
    for (status, size) in [
        (StatusCode::PARTIAL_CONTENT, 6),
        (StatusCode::NOT_FOUND, 6),
        (StatusCode::NOT_MODIFIED, 6),
        (StatusCode::OK, 7),
        (StatusCode::OK, 5),
    ] {
        let body = response(status, size).into_body();
        assert_eq!(to_bytes(body, 10).await.unwrap(), "abcdef");
    }
    assert_eq!(sent.load(Ordering::SeqCst), 0);
    let full = response(StatusCode::OK, 6).into_body();
    assert_eq!(sent.load(Ordering::SeqCst), 0);
    assert_eq!(to_bytes(full, 10).await.unwrap(), "abcdef");
    assert_eq!(sent.load(Ordering::SeqCst), 1);
}

#[test]
fn expiry_plan_skips_invalid_permanent_and_notified_links_and_handles_offsets() {
    let (_dir, app) = fixture();
    let db = app.db().unwrap();
    db.execute_batch(
        "INSERT INTO share_links (album,secret_key,expires_at,notified) VALUES
         ('Trip','a','2025-01-01T00:00:00.000Z',0),
         ('Trip','b','2025-01-01T01:00:00.025+01:00',0),
         ('Trip','c','2024-12-31 23:59:00',1),
         ('Trip','d',NULL,0),
         ('Trip','e','not a date',0),
         ('Trip','f','2025-06-01T00:00:00Z',0);",
    )
    .unwrap();
    let now = 1_735_689_600_000;
    assert_eq!(expiry_plan(&db, now).unwrap(), (vec![1], now + 25));
    let (mut due, next) = expiry_plan(&db, now + 25).unwrap();
    due.sort();
    assert_eq!(due, [1, 2]);
    assert_eq!(next, now + 25 + 3_600_000);
}

#[tokio::test]
async fn expiry_retries_failure_and_rechecks_renamed_or_revoked_links() {
    let (_dir, app) = fixture();
    let db = app.db().unwrap();
    db.execute_batch(
        "INSERT INTO share_links (album, secret_key, expires_at) VALUES
         ('Trip','a','2020-01-01'),('Trip','b','2020-01-01'),('Trip','c','2020-01-01');",
    )
    .unwrap();
    let failed = deliver_expiry(&app, 1, |_| async {
        Err(ApiError::internal("delivery failed"))
    })
    .await;
    assert!(failed.is_err());
    let status = |id| {
        db.query_row("SELECT notified FROM share_links WHERE id = ?", [id], |r| {
            r.get::<_, i64>(0)
        })
        .unwrap()
    };
    assert_eq!(status(1), 0);
    db.execute_batch(
        "UPDATE albums SET name = 'Travel';
         DELETE FROM share_links WHERE id = 2;
         UPDATE share_links SET expires_at = '2099-01-01' WHERE id = 3;",
    )
    .unwrap();
    deliver_expiry(&app, 1, |album| async move {
        assert_eq!(album, "Travel");
        Ok(())
    })
    .await
    .unwrap();
    assert_eq!(status(1), 1);
    for id in 1..=3 {
        deliver_expiry(&app, id, |_| async {
            panic!("already sent, revoked, or extended")
        })
        .await
        .unwrap();
    }
    assert_eq!(status(3), 0);
}

#[tokio::test]
async fn expiry_does_not_mark_a_rescheduled_link_after_delivery() {
    let (_dir, app) = fixture();
    let db = app.db().unwrap();
    db.execute(
        "INSERT INTO share_links (album, secret_key, expires_at) VALUES ('Trip','a','2020-01-01')",
        [],
    )
    .unwrap();
    deliver_expiry(&app, 1, |_| async {
        db.execute("UPDATE share_links SET expires_at = '2099-01-01'", [])?;
        Ok(())
    })
    .await
    .unwrap();
    let notified: i64 = db
        .query_row("SELECT notified FROM share_links", [], |r| r.get(0))
        .unwrap();
    assert_eq!(notified, 0);
}

#[tokio::test]
async fn milestones_resume_at_the_last_delivered_threshold_and_never_regress() {
    assert_eq!(milestone_label(100), "100");
    assert_eq!(milestone_label(5_000), "5,000");
    assert_eq!(milestone_label(1_000_000), "1,000,000");
    let (_dir, app) = fixture();
    let db = app.db().unwrap();
    db.execute(
        "INSERT INTO album_view_counts (album, view_count, last_milestone) VALUES ('Trip', 14999, 100)",
        []
    ).unwrap();
    let last = || {
        db.query_row(
            "SELECT last_milestone FROM album_view_counts WHERE album = 'Trip'",
            [],
            |r| r.get::<_, i64>(0),
        )
        .unwrap()
    };
    assert_eq!(update_milestones(&app).await.unwrap(), 3); // 1k, 5k and 10k
    assert_eq!(last(), 10_000);
    assert_eq!(update_milestones(&app).await.unwrap(), 0);
    assert_eq!(last(), 10_000);
    db.execute("UPDATE album_view_counts SET view_count = 15000", [])
        .unwrap();
    check_milestones(&app).await.unwrap();
    assert_eq!(last(), 15_000);
    db.execute("UPDATE album_view_counts SET view_count = 100", [])
        .unwrap();
    check_milestones(&app).await.unwrap();
    assert_eq!(last(), 15_000);
}

#[tokio::test]
async fn version_marker_is_kept_on_the_gallery_volume() {
    let (dir, app) = fixture();
    let path = dir.path().join(".last-version");
    check_version(&app).await.unwrap();
    assert_eq!(fs::read_to_string(&path).unwrap(), VERSION);
    fs::write(&path, "0.1.0\n").unwrap();
    check_version(&app).await.unwrap();
    assert_eq!(fs::read_to_string(&path).unwrap(), VERSION);
    fs::write(&path, format!("{VERSION}\n")).unwrap();
    check_version(&app).await.unwrap();
    assert_eq!(fs::read_to_string(path).unwrap(), format!("{VERSION}\n"));
}

#[test]
fn disk_percentage_rounds_down_without_integer_overflow() {
    assert!(storage_summary(10, 0).is_err());
    assert_eq!(storage_summary(109, 1000).unwrap().0, 10);
    assert_eq!(storage_summary(110, 1000).unwrap().0, 11);
    assert_eq!(
        storage_summary(1 << 30, 10 << 30).unwrap(),
        (10, "1.00 GiB".to_owned())
    );
    assert_eq!(storage_summary(u64::MAX, u64::MAX).unwrap().0, 100);
}

#[tokio::test]
async fn new_share_wakes_the_idle_scheduler_and_shutdown_stops_it() {
    let (_dir, app) = fixture();
    let db = app.db().unwrap();
    let worker = app.clone();
    let task = tokio::spawn(async move {
        worker
            .shutdown
            .run_until_cancelled(run_expiries(&worker))
            .await
    });
    tokio::task::yield_now().await;
    db.execute(
        "INSERT INTO share_links (album, secret_key, expires_at) VALUES ('Trip','a','2020-01-01')",
        [],
    )
    .unwrap();
    shares_changed();
    shares_changed();
    tokio::time::timeout(Duration::from_secs(3), async {
        while !db
            .query_row("SELECT notified FROM share_links", [], |row| {
                row.get::<_, bool>(0)
            })
            .unwrap()
        {
            sleep(Duration::from_millis(10)).await;
        }
    })
    .await
    .expect("pending share should be processed without waiting for the hourly rescan");
    app.shutdown.cancel();
    assert!(task.await.unwrap().is_none());
}

#[cfg(unix)]
#[tokio::test]
async fn version_marker_cannot_follow_a_symbolic_link() {
    let (dir, app) = fixture();
    let target = dir.path().join("other");
    fs::write(&target, "unchanged").unwrap();
    std::os::unix::fs::symlink(&target, dir.path().join(".last-version")).unwrap();
    assert!(check_version(&app).await.is_err());
    assert_eq!(fs::read_to_string(target).unwrap(), "unchanged");
}
