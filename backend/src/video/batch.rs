use super::{HEADER, Identity, Settings, ffmpeg, process_one, source_path};
use crate::{ApiError, ApiResult, App, safe_path};
use std::{
    fs,
    io::Write,
    path::{Path, PathBuf},
    sync::Mutex,
};
use tempfile::NamedTempFile;

#[derive(Default)]
struct Counts {
    completed: usize,
    skipped: usize,
    errors: usize,
}

impl Counts {
    fn finish(self, action: &str, log: impl Fn(&str)) -> ApiResult<()> {
        log(&format!("{action}: {}", self.completed));
        log(&format!("Skipped: {}", self.skipped));
        log(&format!("Errors: {}", self.errors));
        if self.errors > 0 {
            return Err(ApiError::internal("Some videos could not be processed"));
        }
        Ok(())
    }
}

fn registered_videos(app: &App) -> ApiResult<Vec<(i64, String, String)>> {
    let db = app.db()?;
    let mut query = db.prepare(
        "SELECT id, album, filename FROM image_metadata
         WHERE media_type='video' ORDER BY album,filename",
    )?;
    Ok(query
        .query_map([], |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?)))?
        .collect::<rusqlite::Result<_>>()?)
}

pub async fn reprocess_all(app: &App, log: impl Fn(&str) + Send + Sync) -> ApiResult<()> {
    let settings = Settings::read(&app.config())?;
    let worker = app.clone();
    let rows = tokio::task::spawn_blocking(move || registered_videos(&worker)).await??;
    let mut counts = Counts::default();
    for (id, album, filename) in rows {
        let result = async {
            let path = source_path(app, &album, &filename)?;
            if !path.try_exists()? || !path.is_file() {
                return Ok(false);
            }
            log(&format!("Re-encoding {album}/{filename}"));
            let last = Mutex::new((String::new(), 0));
            process_one(
                app,
                &album,
                &filename,
                Some(id),
                &settings,
                |stage, percent, _| {
                    let step = percent / 25 * 25;
                    let mut prev = last.lock().unwrap();
                    if prev.0 != stage || prev.1 != step {
                        *prev = (stage.to_string(), step);
                        log(&format!("{stage} {step}%"));
                    }
                },
            )
            .await?;
            Ok::<_, ApiError>(true)
        }
        .await;
        match result {
            Ok(true) => counts.completed += 1,
            Ok(false) => counts.skipped += 1,
            Err(e) => {
                log(&format!("Failed to reprocess video {id}: {e}"));
                counts.errors += 1;
            }
        }
    }
    counts.finish("Reprocessed", log)
}

fn directories(parent: &Path) -> ApiResult<Vec<String>> {
    let mut names = Vec::new();
    for entry in fs::read_dir(parent)? {
        let entry = entry?;
        if entry.file_type()?.is_dir()
            && let Ok(name) = entry.file_name().into_string()
            && crate::valid_name(&name)
            && !name.starts_with('.')
        {
            names.push(name);
        }
    }
    names.sort_unstable();
    Ok(names)
}

fn scan(app: &App) -> ApiResult<Vec<(String, String)>> {
    let root = safe_path(&app.data, &["video"])?;
    let mut videos = Vec::new();
    if root.try_exists()? {
        for album in directories(&root)? {
            for name in directories(&safe_path(&root, &[&album])?)? {
                videos.push((album.clone(), name));
            }
        }
    }
    Ok(videos)
}

fn first_segment(directory: &Path) -> ApiResult<Option<PathBuf>> {
    for entry in fs::read_dir(directory)? {
        let entry = entry?;
        let name = entry.file_name();
        if entry.file_type()?.is_file()
            && let Some(number) = name
                .to_str()
                .and_then(|s| s.strip_prefix("segment"))
                .and_then(|s| s.strip_suffix(".ts"))
            && !number.is_empty()
            && number.bytes().all(|c| c.is_ascii_digit())
        {
            return Ok(Some(entry.path()));
        }
    }
    Ok(None)
}

async fn regenerate(
    app: &App,
    settings: &Settings,
    album: &str,
    name: &str,
    force: bool,
) -> ApiResult<bool> {
    let dir = safe_path(&app.data, &["video", album, name])?;
    let initial = Identity::read(&dir)?;
    let master = safe_path(&dir, &["master.m3u8"])?;
    if !force && master.try_exists()? {
        return Ok(false);
    }
    let mut playlist = HEADER.to_owned();
    for tier in &settings.tiers {
        let path = safe_path(&dir, &[&tier.name, "playlist.m3u8"])?;
        if !path.is_file() {
            continue;
        }
        // Old videos may lack a usable segment. Omit the optional dimensions then.
        let dimensions = match first_segment(path.parent().unwrap())? {
            Some(segment) => ffmpeg::inspect(&segment, true)
                .await
                .ok()
                .map(|m| (m.width, m.height)),
            None => None,
        };
        tier.add_to(&mut playlist, dimensions);
    }
    if playlist == HEADER {
        return Err(ApiError::bad("No resolution playlists found"));
    }
    let _guard = app.media_lock.lock().await;
    let master = safe_path(&app.data, &["video", album, name, "master.m3u8"])?;
    if !force && master.try_exists()? {
        return Ok(false);
    }
    if initial != Identity::read(&dir)? {
        return Err(ApiError::conflict(
            "Video changed during playlist generation",
        ));
    }
    let mut temp = NamedTempFile::new_in(dir)?;
    temp.write_all(playlist.as_bytes())?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        temp.as_file()
            .set_permissions(fs::Permissions::from_mode(0o644))?;
    }
    temp.persist(master).map_err(|e| e.error)?;
    Ok(true)
}

pub async fn playlists(app: &App, force: bool, log: impl Fn(&str) + Send + Sync) -> ApiResult<()> {
    let settings = Settings::read(&app.config())?;
    let worker = app.clone();
    let rows = tokio::task::spawn_blocking(move || scan(&worker)).await??;
    let mut counts = Counts::default();
    for (album, name) in rows {
        match regenerate(app, &settings, &album, &name, force).await {
            Ok(true) => {
                log(&format!("Generated {album}/{name}/master.m3u8"));
                counts.completed += 1;
            }
            Ok(false) => counts.skipped += 1,
            Err(e) => {
                log(&format!(
                    "Unable to regenerate playlist for {album}/{name}: {e}"
                ));
                counts.errors += 1;
            }
        }
    }
    counts.finish("Generated", log)
}
