//! Both routes render from one frame, then publish the pair under the media lock.
use super::{
    ApiError, ApiResult, App, Session, VALIDATORS, album_info, albums, multipart, photos,
    safe_path, video,
};
use axum::{
    Extension, Json,
    extract::{Multipart, Path, State},
};
use serde_json::{Value, json};
use std::{
    fs,
    io::Write,
    path::{Path as FsPath, PathBuf},
    time::SystemTime,
};
use tempfile::NamedTempFile;
use tokio::task::spawn_blocking;

#[derive(PartialEq)]
struct Source {
    album_id: i64,
    #[cfg(unix)]
    identity: (u64, u64),
    modified: SystemTime,
    size: u64,
}

fn source(app: &App, album: &str, filename: &str) -> ApiResult<Source> {
    if !crate::valid_name(filename)
        || filename.starts_with('.')
        || filename.contains("..")
        || !albums::is_video(filename)
    {
        return Err(ApiError::bad("Invalid video name"));
    }
    let info = album_info(app, &app.db()?, album)?;
    let path = safe_path(&app.data, &["photos", album, filename])?;
    let meta = fs::symlink_metadata(path)
        .ok()
        .filter(fs::Metadata::is_file)
        .ok_or_else(|| ApiError::not_found("Video not found"))?;
    if albums::poster_conflict(&info.directory, filename)? {
        return Err(ApiError::conflict("Another file shares this video poster"));
    }
    Ok(Source {
        album_id: info.id,
        #[cfg(unix)]
        identity: {
            use std::os::unix::fs::MetadataExt;
            (meta.dev(), meta.ino())
        },
        modified: meta.modified()?,
        size: meta.len(),
    })
}

pub(super) async fn custom(
    State(app): State<App>,
    Extension(session): Extension<Session>,
    Path((album, filename)): Path<(String, String)>,
    form: Multipart,
) -> ApiResult<Json<Value>> {
    session.manager()?;
    let initial = source(&app, &album, &filename)?;
    let input = multipart::read(&app.data, form, true).await?;
    let permit = VALIDATORS
        .acquire()
        .await
        .map_err(|_| ApiError::internal("Upload unavailable"))?;
    let pair = spawn_blocking(move || {
        let _permit = permit;
        render(photos::decode_file(input.file.path())?)
    })
    .await??;
    publish(app, session, album, filename, initial, pair).await?;
    Ok(Json(
        json!({"success":true, "message":"Thumbnail updated successfully"}),
    ))
}

pub(super) async fn select(
    State(app): State<App>,
    Extension(session): Extension<Session>,
    Path((album, filename)): Path<(String, String)>,
    Json(body): Json<Value>,
) -> ApiResult<Json<Value>> {
    session.manager()?;
    let initial = source(&app, &album, &filename)?;
    let seconds = body["timestamp"]
        .as_f64()
        .filter(|n| n.is_finite() && *n >= 0.0)
        .ok_or_else(|| ApiError::bad("Valid timestamp is required"))?;
    let path = safe_path(&app.data, &["video", &album, &filename, "original.mp4"])?;
    if !path.is_file() {
        return Err(ApiError::not_found("Video not found or not yet processed"));
    }
    let permit = VALIDATORS
        .acquire()
        .await
        .map_err(|_| ApiError::internal("Upload unavailable"))?;
    let frame = video::frame(&path, seconds, 0)
        .await
        .map_err(|_| ApiError::bad("No video frame at this timestamp"))?;
    let pair = spawn_blocking(move || {
        let _permit = permit;
        render(photos::decode(&frame)?)
    })
    .await??;
    publish(app, session, album, filename, initial, pair).await?;
    Ok(Json(
        json!({"success":true, "message":"Thumbnail updated successfully", "timestamp": format!("{seconds:.3}")}),
    ))
}

type Pair = [Vec<u8>; 2];

fn render(image: image::DynamicImage) -> ApiResult<Pair> {
    Ok([
        photos::jpeg(&image, 512, 80)?,
        photos::jpeg(&image, 2048, 90)?,
    ])
}

async fn publish(
    app: App,
    session: Session,
    album: String,
    filename: String,
    initial: Source,
    pair: Pair,
) -> ApiResult<()> {
    let guard = app.media_lock.clone().lock_owned().await;
    spawn_blocking(move || {
        let _guard = guard;
        if !session.active_manager() {
            return Err(ApiError::unauthorized("Session expired"));
        }
        if initial != source(&app, &album, &filename)? {
            return Err(ApiError::conflict(
                "Video changed during thumbnail generation",
            ));
        }
        let stem = filename
            .rsplit_once('.')
            .ok_or_else(|| ApiError::bad("Invalid video name"))?
            .0;
        write_pair(&app.data, &album, &format!("{stem}.jpg"), pair)
    })
    .await?
}

struct Staged {
    temp: NamedTempFile,
    target: PathBuf,
}

fn write_pair(data: &FsPath, album: &str, poster: &str, [small, large]: Pair) -> ApiResult<()> {
    let stage = |variant: &str, bytes: &[u8]| -> ApiResult<Staged> {
        let dir = safe_path(data, &["optimized", variant, album])?;
        fs::create_dir_all(&dir)?;
        let target = safe_path(&dir, &[poster])?;
        if target.try_exists()? && !target.is_file() {
            return Err(ApiError::conflict("Invalid poster destination"));
        }
        let mut temp = tempfile::Builder::new()
            .prefix(".thumbnail-")
            .tempfile_in(dir)?;
        temp.write_all(bytes)?;
        temp.flush()?;
        Ok(Staged { temp, target })
    };
    let a = stage("thumbnail", &small)?;
    let b = stage("modal", &large)?;
    // Keep the previous thumbnail available for rollback until both renames succeed.
    let backup = if a.target.try_exists()? {
        let dir = tempfile::tempdir_in(a.temp.path().parent().unwrap())?;
        fs::hard_link(&a.target, dir.path().join("original"))?;
        Some(dir)
    } else {
        None
    };
    a.temp.persist(&a.target).map_err(|e| e.error)?;
    if let Err(err) = b.temp.persist(&b.target) {
        if let Some(dir) = backup {
            fs::rename(dir.path().join("original"), a.target)?;
        } else {
            fs::remove_file(a.target)?;
        }
        return Err(err.error.into());
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn posters_keep_aspect_and_fail_together() {
        let data = tempfile::tempdir().unwrap();
        let small = data.path().join("optimized/thumbnail/Clips/Clip.jpg");
        let large = data.path().join("optimized/modal/Clips/Clip.jpg");
        let image = image::DynamicImage::new_rgb8(600, 300);
        write_pair(data.path(), "Clips", "Clip.jpg", render(image).unwrap()).unwrap();
        assert_eq!(image::image_dimensions(&small).unwrap(), (512, 256));
        assert_eq!(image::image_dimensions(&large).unwrap(), (600, 300));
        let previous = fs::read(&small).unwrap();
        fs::remove_file(&large).unwrap();
        fs::create_dir(&large).unwrap();
        assert!(write_pair(data.path(), "Clips", "Clip.jpg", [vec![1], vec![2]]).is_err());
        assert_eq!(fs::read(small).unwrap(), previous);
    }
}
