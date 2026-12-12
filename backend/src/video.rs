//! Upload processing, HLS generation and video maintenance jobs.
mod batch;
mod ffmpeg;

pub use batch::{playlists, reprocess_all};
pub use ffmpeg::{frame, probe, test_gpu};

use crate::{ApiError, ApiResult, App, albums, safe_path};
use rusqlite::OptionalExtension;
use serde_json::Value;
use std::{
    fs,
    path::{Path, PathBuf},
};
use tempfile::TempDir;
use tokio::sync::Semaphore;

#[derive(Clone, Copy, Debug)]
pub struct Metadata {
    pub width: u32,
    pub height: u32,
    pub duration: f64,
    pub rotation: i32,
}

struct Tier {
    name: String,
    height: u32,
    video: u32,
    audio: u32,
}
struct Settings {
    hardware: bool,
    segment: u64,
    tiers: Vec<Tier>,
}

fn bitrate(value: &Value, digits: usize) -> ApiResult<u32> {
    value
        .as_str()
        .and_then(|s| s.strip_suffix(['k', 'K']))
        .filter(|s| {
            s.len() <= digits && !s.starts_with('0') && s.bytes().all(|c| c.is_ascii_digit())
        })
        .and_then(|s| s.parse().ok())
        .ok_or_else(|| ApiError::bad("Invalid video or audio bitrate"))
}

impl Settings {
    fn read(config: &Value) -> ApiResult<Self> {
        let video = &config["environment"]["optimization"]["video"];
        let hardware = video["hardwareAcceleration"].as_bool().unwrap_or(false);
        let segment = video
            .get("segmentDuration")
            .map_or(Some(4), Value::as_u64)
            .filter(|v| (1..=10).contains(v))
            .ok_or_else(|| ApiError::bad("Invalid segment duration"))?;
        let defaults: Value;
        let resolutions = if video["resolutions"].is_null() {
            defaults = serde_json::from_str(include_str!("../../config/config.defaults.json"))?;
            &defaults["environment"]["optimization"]["video"]["resolutions"]
        } else {
            &video["resolutions"]
        };
        let mut tiers = Vec::new();
        for (name, item) in resolutions
            .as_object()
            .ok_or_else(|| ApiError::bad("No video resolutions configured"))?
        {
            if item["enabled"] != true {
                continue;
            }
            let height = item["height"].as_u64().unwrap_or(0);
            if !matches!(height, 240 | 360 | 720 | 1080) || *name != format!("{height}p") {
                return Err(ApiError::bad("Invalid video resolution"));
            }
            tiers.push(Tier {
                name: name.clone(),
                height: height as u32,
                video: bitrate(&item["videoBitrate"], 6)?,
                audio: bitrate(&item["audioBitrate"], 3)?,
            });
        }
        if tiers.is_empty() {
            return Err(ApiError::bad("No video resolutions enabled"));
        }
        tiers.sort_by_key(|t| t.height);
        Ok(Self {
            hardware,
            segment,
            tiers,
        })
    }

    fn for_height(&self, height: u32) -> &[Tier] {
        // Allow one rendition for clips smaller than the lowest configured tier.
        &self.tiers[..self.tiers.partition_point(|t| t.height <= height).max(1)]
    }
}

const HEADER: &str = "#EXTM3U\n#EXT-X-VERSION:3\n\n";
impl Tier {
    fn add_to(&self, playlist: &mut String, dimensions: Option<(u32, u32)>) {
        let bandwidth = (self.video + self.audio) * 1000;
        playlist.push_str(&format!("#EXT-X-STREAM-INF:BANDWIDTH={bandwidth}"));
        if let Some((w, h)) = dimensions {
            playlist.push_str(&format!(",RESOLUTION={w}x{h}"));
        }
        playlist.push_str(&format!("\n{}/playlist.m3u8\n\n", self.name));
    }
}

#[derive(PartialEq)]
struct Identity {
    #[cfg(unix)]
    inode: (u64, u64),
    size: u64,
    modified: std::time::SystemTime,
}

impl Identity {
    fn read(path: &Path) -> ApiResult<Self> {
        let stat = fs::symlink_metadata(path)?;
        #[cfg(unix)]
        use std::os::unix::fs::MetadataExt;
        Ok(Self {
            #[cfg(unix)]
            inode: (stat.dev(), stat.ino()),
            size: stat.len(),
            modified: stat.modified()?,
        })
    }
}

struct Source {
    path: PathBuf,
    identity: Identity,
    id: Option<i64>,
    targets: [PathBuf; 3],
}

fn source_path(app: &App, album: &str, filename: &str) -> ApiResult<PathBuf> {
    if !albums::is_video(filename)
        || [album, filename]
            .iter()
            .any(|s| s.starts_with('.') || s.contains(".."))
    {
        return Err(ApiError::bad("Unsupported album or video filename"));
    }
    safe_path(&app.data, &["photos", album, filename])
}

impl Source {
    // Called under the media lock before encoding and again just before publication.
    fn read(app: &App, album: &str, filename: &str) -> ApiResult<Self> {
        let path = source_path(app, album, filename)?;
        if !path.is_file() {
            return Err(ApiError::not_found("Video file not found"));
        }
        if albums::poster_conflict(path.parent().unwrap(), filename)? {
            return Err(ApiError::conflict(
                "Video poster conflicts with another file",
            ));
        }
        let stem = filename.rsplit_once('.').unwrap().0;
        let poster = format!("{stem}.jpg");
        let targets = [
            safe_path(&app.data, &["video", album, filename])?,
            safe_path(&app.data, &["optimized", "thumbnail", album, &poster])?,
            safe_path(&app.data, &["optimized", "modal", album, &poster])?,
        ];
        for (i, target) in targets.iter().enumerate() {
            if target.try_exists()?
                && !(if i == 0 {
                    target.is_dir()
                } else {
                    target.is_file()
                })
            {
                return Err(ApiError::conflict("Unexpected video output type"));
            }
        }
        // New uploads are registered after processing. A batch job always has an existing row.
        let record = app
            .db()?
            .query_row(
                "SELECT id,media_type FROM image_metadata WHERE album=?1 AND filename=?2",
                [album, filename],
                |row| Ok((row.get::<_, i64>(0)?, row.get::<_, String>(1)?)),
            )
            .optional()?;
        if record.as_ref().is_some_and(|(_, kind)| kind != "video") {
            return Err(ApiError::conflict("Conflicting media record"));
        }
        Ok(Self {
            identity: Identity::read(&path)?,
            path,
            id: record.map(|r| r.0),
            targets,
        })
    }
}

// All renames stay on the data filesystem. Roll back in reverse order on any failure,
// keeping the staging directory for recovery if the filesystem refuses a rollback.
fn publish(stage: TempDir, targets: &[PathBuf; 3]) -> ApiResult<TempDir> {
    let mut moved: Vec<(PathBuf, PathBuf)> = Vec::new();
    let mut transfer = |from: PathBuf, to: PathBuf| -> std::io::Result<()> {
        fs::rename(&from, &to)?;
        moved.push((from, to));
        Ok(())
    };
    let result = (|| -> std::io::Result<()> {
        for (i, name) in ["video", "thumbnail.jpg", "modal.jpg"].iter().enumerate() {
            let target = &targets[i];
            fs::create_dir_all(target.parent().unwrap())?;
            if target.try_exists()? {
                transfer(target.clone(), stage.path().join(format!("old-{i}")))?;
            }
            transfer(stage.path().join(name), target.clone())?;
        }
        Ok(())
    })();
    if let Err(error) = result {
        let mut failed = false;
        for (from, to) in moved.into_iter().rev() {
            if fs::rename(to, from).is_err() {
                failed = true;
            }
        }
        if failed {
            let recovery = stage.keep();
            tracing::error!(path=?recovery,"Video rollback failed. Retained recovery files");
        }
        return Err(error.into());
    }
    Ok(stage)
}

async fn render(
    source: &Path,
    stage: &Path,
    settings: &Settings,
    progress: impl Fn(&str, u8, &str),
) -> ApiResult<()> {
    let info = probe(source).await?;
    let dir = stage.join("video");
    tokio::fs::create_dir(&dir).await?;
    let original = dir.join("original.mp4");
    let orient = |p| progress("rotation", p, "Correcting orientation...");
    orient(0);
    let display = ffmpeg::orient(source, &original, info, orient).await?;
    orient(100);
    let mut master = HEADER.to_owned();
    for tier in settings.for_height(display.height) {
        let width = 2
            * (f64::from(tier.height) * f64::from(display.width) / f64::from(display.height) / 2.0)
                .round() as u32;
        if !(2..=16384).contains(&width) {
            return Err(ApiError::bad("Unsupported video aspect ratio"));
        }
        let message = format!("Encoding {}...", tier.name);
        let report = |p| progress(&tier.name, p, &message);
        report(0);
        ffmpeg::hls(
            &original,
            &dir.join(&tier.name),
            tier,
            settings,
            display.duration,
            report,
        )
        .await?;
        tier.add_to(&mut master, Some((width, tier.height)));
        report(100);
    }
    tokio::fs::write(dir.join("master.m3u8"), master).await?;
    let seconds = if display.duration > 1.1 { 1.0 } else { 0.0 };
    for (name, file, width, message) in [
        ("thumbnail", "thumbnail.jpg", 512, "Extracting thumbnail..."),
        (
            "modal-preview",
            "modal.jpg",
            2048,
            "Extracting modal preview...",
        ),
    ] {
        progress(name, 0, message);
        let image = frame(&original, seconds, width).await?;
        tokio::fs::write(stage.join(file), image).await?;
        progress(name, 100, message);
    }
    Ok(())
}

pub async fn process(
    app: &App,
    album: &str,
    filename: &str,
    progress: impl Fn(&str, u8, &str) + Send + Sync,
) -> ApiResult<()> {
    process_one(
        app,
        album,
        filename,
        None,
        &Settings::read(&app.config())?,
        progress,
    )
    .await
}

async fn process_one(
    app: &App,
    album: &str,
    filename: &str,
    expected_id: Option<i64>,
    settings: &Settings,
    progress: impl Fn(&str, u8, &str) + Send + Sync,
) -> ApiResult<()> {
    // Prevent simultaneous upload jobs and batch re-encodes from exhausting workers.
    static SLOTS: Semaphore = Semaphore::const_new(2);
    let _slot = SLOTS.acquire().await.expect("static semaphore");
    let snapshot = {
        let app = app.clone();
        let (album, filename) = (album.to_owned(), filename.to_owned());
        let guard = app.media_lock.clone().lock_owned().await;
        tokio::task::spawn_blocking(move || {
            let _guard = guard;
            Source::read(&app, &album, &filename)
        })
        .await??
    };
    if expected_id.is_some() && expected_id != snapshot.id {
        return Err(ApiError::conflict(
            "Video registration changed before encoding",
        ));
    }
    let stage = tempfile::Builder::new()
        .prefix(".video-")
        .tempdir_in(app.data.as_path())?;
    render(&snapshot.path, stage.path(), settings, progress).await?;

    let app = app.clone();
    let (album, filename) = (album.to_owned(), filename.to_owned());
    let guard = app.media_lock.clone().lock_owned().await;
    tokio::task::spawn_blocking(move || {
        let current = Source::read(&app, &album, &filename)?;
        if current.identity != snapshot.identity || current.id != snapshot.id {
            return Err(ApiError::conflict("Video changed during encoding"));
        }
        let retired = publish(stage, &current.targets)?;
        drop(guard);
        drop(retired);
        Ok(())
    })
    .await?
}

#[cfg(test)]
mod tests;
