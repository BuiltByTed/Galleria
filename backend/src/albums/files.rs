//! Original, optimized previews, video posters and HLS trees must move together.
//! Stage on the same filesystem, recording every successful rename for rollback.
use super::{ApiError, ApiResult, App, StatusCode, json, safe_path};
use std::fs;
use std::path::{Path, PathBuf};

const VARIANTS: [&str; 3] = ["thumbnail", "modal", "download"];

pub(crate) fn is_video(name: &str) -> bool {
    name.rsplit_once('.').is_some_and(|(_, ext)| {
        matches!(
            ext.to_ascii_lowercase().as_str(),
            "mp4" | "mov" | "avi" | "mkv" | "webm"
        )
    })
}

pub(super) fn is_media(name: &str) -> bool {
    crate::valid_name(name)
        && !name.starts_with('.')
        && !name.contains("..")
        && (is_video(name)
            || name.rsplit_once('.').is_some_and(|(_, ext)| {
                matches!(
                    ext.to_ascii_lowercase().as_str(),
                    "jpg" | "jpeg" | "png" | "gif" | "webp" | "avif"
                )
            }))
}

pub(crate) fn poster_key(filename: &str) -> Option<String> {
    let (stem, ext) = filename.rsplit_once('.')?;
    (is_video(filename) || ext.eq_ignore_ascii_case("jpg"))
        .then(|| format!("{}.jpg", stem.to_lowercase()))
}

pub(crate) fn poster_conflict(directory: &Path, filename: &str) -> ApiResult<bool> {
    let Some(key) = poster_key(filename) else {
        return Ok(false);
    };
    if !directory.try_exists()? {
        return Ok(false);
    }
    for entry in fs::read_dir(directory)? {
        let other = entry?.file_name();
        let Some(other) = other.to_str() else {
            continue;
        };
        if other != filename && poster_key(other).as_deref() == Some(key.as_str()) {
            return Ok(true);
        }
    }
    Ok(false)
}

pub(crate) fn album_paths(app: &App, album: &str) -> ApiResult<Vec<PathBuf>> {
    let mut paths = vec![safe_path(&app.data, &["photos", album])?];
    for variant in VARIANTS {
        paths.push(safe_path(&app.data, &["optimized", variant, album])?);
    }
    paths.push(safe_path(&app.data, &["video", album])?);
    Ok(paths)
}

fn checked(path: PathBuf, directory: bool) -> ApiResult<PathBuf> {
    if path.try_exists()? && ((directory && !path.is_dir()) || (!directory && !path.is_file())) {
        return Err(ApiError::conflict("Unexpected media file type"));
    }
    Ok(path)
}

// The same ordered list is used for moves and offline maintenance. The first
// path is the original, followed by derivatives (some may not exist).
pub(crate) fn media_paths(app: &App, album: &str, filename: &str) -> ApiResult<Vec<PathBuf>> {
    assets(app, album, filename, false)
}

fn assets(app: &App, album: &str, filename: &str, shared: bool) -> ApiResult<Vec<PathBuf>> {
    let mut paths = vec![checked(
        safe_path(&app.data, &["photos", album, filename])?,
        false,
    )?];
    for variant in VARIANTS {
        paths.push(checked(
            safe_path(&app.data, &["optimized", variant, album, filename])?,
            false,
        )?);
    }
    if is_video(filename) {
        paths.push(checked(
            safe_path(&app.data, &["video", album, filename])?,
            true,
        )?);
        if !shared {
            let stem = filename
                .rsplit_once('.')
                .ok_or_else(|| ApiError::bad("Invalid video name"))?
                .0;
            let poster = format!("{stem}.jpg");
            for variant in VARIANTS {
                paths.push(checked(
                    safe_path(&app.data, &["optimized", variant, album, &poster])?,
                    false,
                )?);
            }
        }
    }
    Ok(paths)
}

#[derive(Default)]
pub(crate) struct Renames {
    moved: Vec<(PathBuf, PathBuf)>,
}

impl Renames {
    pub(crate) fn rename(&mut self, from: PathBuf, to: PathBuf) -> ApiResult<()> {
        if to.try_exists()? {
            return Err(ApiError::conflict("Destination already exists"));
        }
        fs::rename(&from, &to)?;
        self.moved.push((from, to));
        Ok(())
    }

    pub(crate) fn commit(mut self) {
        self.moved.clear();
    }

    // Never restore deleted public files if cleanup fails *after* SQLite commit.
    // Keep the remaining hidden files for recovery and log the exact path.
    pub(crate) fn purge(mut self) {
        for (_, path) in self.moved.drain(..) {
            let result = if path.is_dir() {
                fs::remove_dir_all(&path)
            } else {
                fs::remove_file(&path)
            };
            if let Err(error) = result {
                tracing::error!(?path, %error, "Failed to purge staged media");
            }
        }
    }
}

impl Drop for Renames {
    fn drop(&mut self) {
        for (from, to) in self.moved.iter().rev() {
            // An unrelated writer may have recreated the original in the meantime.
            // Never overwrite it, even if it is a broken symlink.
            if !matches!(fs::symlink_metadata(from), Err(ref err) if err.kind() == std::io::ErrorKind::NotFound)
                || fs::rename(to, from).is_err()
            {
                tracing::error!(?from, ?to, "Could not restore original media path");
            }
        }
    }
}

pub(super) fn stage_deletion(app: &App, album: &str, filename: &str) -> ApiResult<Renames> {
    let root = safe_path(&app.data, &["photos", album])?;
    // A legacy video and a still photo can share the same poster basename.
    // Never delete a JPEG's optimized download along with the video.
    let shared = is_video(filename) && poster_conflict(&root, filename)?;
    let paths = assets(app, album, filename, shared)?;
    if !paths[0].try_exists()? {
        return Err(ApiError::not_found("Photo not found"));
    }
    let mut staged = Renames::default();
    for asset in paths {
        if asset.try_exists()? {
            let temp = asset.with_file_name(format!(".galleria-delete-{}", crate::random_hex(16)));
            staged.rename(asset, temp)?;
        }
    }
    Ok(staged)
}

pub(super) fn stage_move(
    app: &App,
    source: &str,
    destination: &str,
    filename: &str,
) -> ApiResult<Renames> {
    for album in [source, destination] {
        if poster_conflict(&safe_path(&app.data, &["photos", album])?, filename)? {
            return Err(ApiError::json(
                StatusCode::CONFLICT,
                json!({"code":"POSTER_CONFLICT","error":"Another file shares this video poster"}),
            ));
        }
    }
    let from = media_paths(app, source, filename)?;
    let to = media_paths(app, destination, filename)?;
    if !from[0].try_exists()? {
        return Err(ApiError::not_found("Photo not found"));
    }
    // Refuse orphaned destination derivatives as well. Leaving them in place
    // could display a previous album's content before a newly moved preview.
    for asset in &to {
        if asset.try_exists()? {
            return Err(super::duplicate_media());
        }
    }
    let mut moved = Renames::default();
    for (old, new) in from.into_iter().zip(to) {
        if old.try_exists()? {
            let parent = new
                .parent()
                .ok_or_else(|| ApiError::bad("Invalid destination path"))?;
            fs::create_dir_all(parent)?;
            moved.rename(old, new)?;
        }
    }
    Ok(moved)
}
