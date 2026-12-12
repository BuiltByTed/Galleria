//! Shared photo processing for uploads, retries, bulk jobs and the CLI.
use crate::{ApiError, ApiResult, App, albums, safe_path, valid_name};
use futures_util::{StreamExt, stream};
use image::{DynamicImage, ImageFormat};
use serde_json::Value;
use std::{
    collections::HashSet,
    fs::{self, Metadata},
    path::{Path, PathBuf},
    sync::Arc,
    time::SystemTime,
};
use tempfile::NamedTempFile;
use tokio::{sync::Semaphore, task::spawn_blocking};

mod codecs;
pub use codecs::{decode, decode_file, jpeg};

// Bound live full-resolution buffers even if several batch jobs and uploads
// run concurrently. The per-job concurrency setting additionally limits work.
static DECODE_SLOTS: Semaphore = Semaphore::const_new(4);

pub fn is_image(filename: &str) -> bool {
    valid_name(filename)
        && !filename.starts_with('.')
        && !filename.contains("..")
        && filename.rsplit_once('.').is_some_and(|(_, ext)| {
            matches!(
                ext.to_ascii_lowercase().as_str(),
                "jpg" | "jpeg" | "png" | "gif" | "webp" | "avif"
            )
        })
}

#[derive(Clone, Copy)]
struct Variant {
    name: &'static str,
    max: u32,
    quality: u8,
}

fn variants(config: &Value) -> [Variant; 3] {
    let images = &config["environment"]["optimization"]["images"];
    [
        ("thumbnail", 640, 60, 4096),
        ("download", 4096, 100, 16383),
        ("modal", 2048, 90, 8192),
    ]
    .map(|(name, max, quality, limit)| Variant {
        name,
        max: images[name]["maxDimension"]
            .as_u64()
            .unwrap_or(max)
            .clamp(1, limit) as u32,
        quality: images[name]["quality"]
            .as_u64()
            .unwrap_or(quality)
            .clamp(1, 100) as u8,
    })
}

#[derive(Debug)]
struct Source {
    album: String,
    filename: String,
    path: PathBuf,
    metadata: Metadata,
    poster_checked_at: Option<SystemTime>,
}

impl Source {
    fn open(data: &Path, album: &str, filename: &str) -> ApiResult<Self> {
        if !is_image(filename) {
            return Err(ApiError::bad("Invalid image filename"));
        }
        let path = safe_path(data, &["photos", album, filename])?;
        let metadata = path
            .metadata()
            .map_err(|_| ApiError::not_found("Photo not found"))?;
        if !metadata.is_file() {
            return Err(ApiError::bad("Invalid original photo"));
        }
        Ok(Self {
            album: album.into(),
            filename: filename.into(),
            path,
            metadata,
            poster_checked_at: None,
        })
    }

    fn output(&self, data: &Path, variant: Variant) -> ApiResult<PathBuf> {
        safe_path(
            data,
            &["optimized", variant.name, &self.album, &self.filename],
        )
    }

    fn current(&mut self, data: &Path) -> ApiResult<()> {
        let path = safe_path(data, &["photos", &self.album, &self.filename])?;
        let current = path.metadata()?;
        let same = self.metadata.len() == current.len()
            && self.metadata.modified()? == current.modified()?;
        #[cfg(unix)]
        let same = {
            use std::os::unix::fs::MetadataExt;
            same && self.metadata.dev() == current.dev() && self.metadata.ino() == current.ino()
        };
        if !same || !current.is_file() {
            return Err(ApiError::conflict("Photo changed during optimization"));
        }
        // Re-check the poster namespace only if the album changed after
        // scanning, or for an individual upload that bypasses the scan.
        if albums::poster_key(&self.filename).is_some() {
            let directory = path.parent().unwrap();
            let modified = directory.metadata()?.modified()?;
            if self.poster_checked_at != Some(modified) {
                if albums::poster_conflict(directory, &self.filename)? {
                    return Err(ApiError::conflict(
                        "A video shares the same preview filename",
                    ));
                }
                self.poster_checked_at = Some(modified);
            }
        }
        Ok(())
    }

    fn missing(&self, data: &Path, variant: Variant) -> ApiResult<bool> {
        let output = self.output(data, variant)?;
        match output.metadata() {
            Ok(meta) => Ok(!meta.is_file()
                || meta.len() == 0
                || meta.modified()? < self.metadata.modified()?),
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(true),
            Err(e) => Err(e.into()),
        }
    }
}

async fn process(
    app: &App,
    mut source: Source,
    settings: [Variant; 3],
    force: bool,
    mut progress: impl FnMut(u8) + Send,
) -> ApiResult<bool> {
    let mut needed = Vec::new();
    for variant in settings {
        if force || source.missing(&app.data, variant)? {
            needed.push(variant);
        }
    }
    if needed.is_empty() {
        return Ok(false);
    }

    let slot = DECODE_SLOTS
        .acquire()
        .await
        .map_err(|_| ApiError::internal("Image processor unavailable"))?;
    let path = source.path.clone();
    let format = ImageFormat::from_path(&path).map_err(|_| ApiError::bad("Unsupported format"))?;
    // Keep the permit with the image if the async caller is cancelled
    // while its blocking decoder or encoder is still running.
    let image = Arc::new(spawn_blocking(move || decode_file(&path).map(|img| (img, slot))).await??);
    for (index, &size) in needed.iter().enumerate() {
        let mut temporary = {
            let _lock = app.media_lock.lock().await;
            source.current(&app.data)?;
            let output = source.output(&app.data, size)?;
            let directory = output.parent().unwrap();
            fs::create_dir_all(directory)?;
            NamedTempFile::new_in(directory)?
        };

        // No lock during encoding. A cancelled job may finish writing its
        // temporary file but can never publish the result after cancellation.
        let pixels = image.clone();
        let temporary = spawn_blocking(move || -> ApiResult<NamedTempFile> {
            codecs::encode(&pixels.0, size, format, &mut temporary)?;
            Ok(temporary)
        })
        .await??;
        {
            let _lock = app.media_lock.lock().await;
            source.current(&app.data)?;
            temporary
                .persist(source.output(&app.data, size)?)
                .map_err(|e| e.error)?;
        }
        progress(((index + 1) * 100 / needed.len()) as u8);
    }
    Ok(true)
}

pub async fn optimize_one(
    app: &App,
    album: &str,
    filename: &str,
    mut on_progress: impl FnMut(u8) + Send,
) -> ApiResult<()> {
    let source = Source::open(&app.data, album, filename)?;
    on_progress(0);
    process(app, source, variants(&app.config()), true, on_progress).await?;
    Ok(())
}

fn scan(data: &Path, selected: Option<String>) -> ApiResult<Vec<Source>> {
    let mut albums = vec![];
    let root = safe_path(data, &["photos"])?;
    if let Some(name) = selected {
        if !safe_path(&root, &[&name])?.is_dir() {
            return Err(ApiError::not_found("Album not found"));
        }
        albums.push(name);
    } else {
        for entry in fs::read_dir(&root)? {
            let entry = entry?;
            if entry.file_type()?.is_dir()
                && let Ok(name) = entry.file_name().into_string()
                && valid_name(&name)
                && !name.starts_with('.')
            {
                albums.push(name);
            }
        }
    }
    let mut sources = vec![];
    for album in albums {
        let dir = safe_path(&root, &[&album])?;
        let modified = dir.metadata()?.modified()?;
        let mut seen = HashSet::new();
        let mut collisions = HashSet::new();
        let first = sources.len();
        for entry in fs::read_dir(dir)? {
            let entry = entry?;
            let Ok(filename) = entry.file_name().into_string() else {
                continue;
            };
            if let Some(key) = albums::poster_key(&filename)
                && !seen.insert(key.clone())
            {
                collisions.insert(key);
            }
            if entry.file_type()?.is_file() && is_image(&filename) {
                sources.push(Source::open(data, &album, &filename)?);
            }
        }
        // One pass over the album, not one directory listing per JPEG.
        for source in &mut sources[first..] {
            if !albums::poster_key(&source.filename).is_some_and(|key| collisions.contains(&key)) {
                source.poster_checked_at = Some(modified);
            }
        }
    }
    Ok(sources)
}

/// Process at most the requested number of originals at once. The progress
/// callback receives completed, total and a label. Return changed image count.
pub async fn optimize_all(
    app: &App,
    album: Option<&str>,
    force: bool,
    concurrency: Option<usize>,
    mut on_progress: impl FnMut(usize, usize, &str) + Send,
) -> ApiResult<usize> {
    let config = app.config();
    let requested = concurrency.unwrap_or_else(|| {
        config["environment"]["optimization"]["concurrency"]
            .as_u64()
            .unwrap_or(4) as usize
    });
    if requested == 0 {
        return Err(ApiError::bad("Invalid concurrency"));
    }
    let jobs = requested
        .min(256)
        .min(std::thread::available_parallelism().map_or(1, usize::from));
    let settings = variants(&config);
    let data = app.data.clone();
    let album = album.map(str::to_owned);
    let sources = spawn_blocking(move || scan(&data, album)).await??;
    let total = sources.len();
    let mut pending = stream::iter(sources)
        .map(|source| async move {
            let label = format!("{}/{}", source.album, source.filename);
            (label, process(app, source, settings, force, |_| {}).await)
        })
        .buffer_unordered(jobs);
    let mut completed = 0;
    let mut changed = 0;
    let mut errors = 0;
    while let Some((label, result)) = pending.next().await {
        completed += 1;
        match result {
            Ok(processed) => {
                changed += usize::from(processed);
                on_progress(completed, total, &label);
            }
            Err(_) => {
                errors += 1;
                on_progress(completed, total, &format!("Failed: {label}"));
            }
        }
    }
    if errors > 0 {
        return Err(ApiError::internal(format!(
            "{errors} photos failed to optimize"
        )));
    }
    Ok(changed)
}

#[cfg(test)]
mod tests;
