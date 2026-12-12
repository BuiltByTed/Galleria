use crate::{ApiError, ApiResult, App, Session, photos, safe_path};
use axum::{
    Extension, Json,
    extract::{FromRequest, Multipart, Request, State, multipart::MultipartError},
    http::StatusCode,
};
use image::{DynamicImage, ImageFormat, imageops::FilterType};
use serde_json::{Value, json};
use std::{
    fs,
    io::{Cursor, Write},
    path::Path,
};
use tempfile::NamedTempFile;
use tokio::task::spawn_blocking;

const MAX_UPLOAD: usize = 5 * 1024 * 1024;
const DEFAULT_ICON: &[u8] = include_bytes!("../../../config/icons/icon-512.png");

fn too_large() -> ApiError {
    ApiError::new(
        StatusCode::PAYLOAD_TOO_LARGE,
        "Avatar must be 5 MB or smaller",
    )
}

fn multipart_error(error: MultipartError) -> ApiError {
    if error.status() == StatusCode::PAYLOAD_TOO_LARGE {
        too_large()
    } else {
        ApiError::bad("Please upload one image")
    }
}

async fn file_bytes(request: Request, app: &App) -> ApiResult<Vec<u8>> {
    let mut form = Multipart::from_request(request, app)
        .await
        .map_err(|_| ApiError::bad("Expected a multipart avatar upload"))?;
    let mut bytes = Vec::new();
    {
        let mut field = form
            .next_field()
            .await
            .map_err(multipart_error)?
            .ok_or_else(|| ApiError::bad("No avatar uploaded"))?;
        if field.name() != Some("avatar")
            || !field
                .content_type()
                .is_some_and(|mime| mime.starts_with("image/"))
        {
            return Err(ApiError::bad("Please upload an image in the avatar field"));
        }
        while let Some(chunk) = field.chunk().await.map_err(multipart_error)? {
            if bytes.len() + chunk.len() > MAX_UPLOAD {
                return Err(too_large());
            }
            bytes.extend_from_slice(&chunk);
        }
    }
    if bytes.is_empty() || form.next_field().await.map_err(multipart_error)?.is_some() {
        return Err(ApiError::bad("Please upload one image"));
    }
    Ok(bytes)
}

fn encode(image: &DynamicImage, format: ImageFormat) -> ApiResult<Vec<u8>> {
    let mut buffer = Cursor::new(Vec::new());
    image
        .write_to(&mut buffer, format)
        .map_err(anyhow::Error::from)?;
    Ok(buffer.into_inner())
}

struct Icons {
    avatar: Vec<u8>,
    header: Vec<u8>,
    small: Vec<u8>,
    ico: Vec<u8>,
}

impl Icons {
    fn render(image: DynamicImage) -> ApiResult<Self> {
        // Crop before scaling to bound intermediate allocations for panoramas.
        let (w, h) = (image.width(), image.height());
        let side = w.min(h);
        let square = if w == h {
            image
        } else {
            image.crop_imm((w - side) / 2, (h - side) / 2, side, side)
        };
        let base = DynamicImage::ImageRgba8(
            square
                .resize_exact(512, 512, FilterType::Lanczos3)
                .into_rgba8(),
        );
        let scaled =
            |size, format| encode(&base.resize_exact(size, size, FilterType::Lanczos3), format);
        let icon = scaled(32, ImageFormat::Png)?;
        // A single PNG entry with a six-byte ICO header and 16-byte directory.
        let mut ico = vec![0, 0, 1, 0, 1, 0, 32, 32, 0, 0, 1, 0, 32, 0];
        ico.extend_from_slice(&(icon.len() as u32).to_le_bytes());
        ico.extend_from_slice(&22u32.to_le_bytes());
        ico.extend_from_slice(&icon);

        Ok(Self {
            avatar: encode(&base, ImageFormat::Png)?,
            header: scaled(80, ImageFormat::WebP)?,
            small: scaled(192, ImageFormat::Png)?,
            ico,
        })
    }

    fn save(&self, data: &Path, replace_avatar: bool) -> ApiResult<()> {
        let photos = safe_path(data, &["photos"])?;
        let icons = safe_path(data, &["icons"])?;
        fs::create_dir_all(&photos)?;
        fs::create_dir_all(&icons)?;
        let mut pending = Vec::new();
        for (directory, name, bytes) in [
            (&icons, "icon-192.png", &self.small),
            (&icons, "apple-touch-icon.png", &self.small),
            (&icons, "icon-512.png", &self.avatar),
            (&icons, "favicon.png", &self.avatar),
            (&icons, "favicon.ico", &self.ico),
            (&photos, "avatar-header.webp", &self.header),
            (&photos, "avatar.png", &self.avatar),
        ] {
            if name == "avatar.png" && !replace_avatar {
                continue;
            }
            let destination = safe_path(directory, &[name])?;
            let mut staged = NamedTempFile::new_in(directory)?;
            staged.write_all(bytes)?;
            pending.push((staged, destination));
        }
        // Finish all encodes and writes before publishing any of the variants.
        for (file, destination) in pending {
            file.persist(destination).map_err(|error| error.error)?;
        }
        Ok(())
    }
}

// Called under the media lock on startup and during setup. Preserve custom
// avatar originals, including older uploads from before the WebP header.
pub(super) async fn ensure_avatar(app: &App) -> ApiResult<()> {
    let data = app.data.clone();
    spawn_blocking(move || {
        let avatar = safe_path(&data, &["photos", "avatar.png"])?;
        let custom = avatar.try_exists()?;
        let source = if custom {
            photos::decode_file(&avatar)?
        } else {
            photos::decode(DEFAULT_ICON)?
        };
        Icons::render(source)?.save(&data, !custom)
    })
    .await?
}

pub async fn generate_favicons(app: &App) -> ApiResult<()> {
    let _media = app.media_lock.lock().await;
    ensure_avatar(app).await
}

pub(super) fn paths() -> Value {
    json!({
        "avatarPath": "/photos/avatar.png",
        "headerAvatarPath": "/photos/avatar-header.webp",
        "avatarCacheBust": chrono::Utc::now().timestamp_millis(),
        "faviconPath": "/favicon.ico"
    })
}

pub(super) async fn setup_upload(
    State(app): State<App>,
    request: Request,
) -> ApiResult<Json<Value>> {
    super::require_new_install(&app, &app.db()?)?;
    upload(app, request, None).await
}

pub(super) async fn manager_upload(
    State(app): State<App>,
    Extension(session): Extension<Session>,
    request: Request,
) -> ApiResult<Json<Value>> {
    session.manager()?;
    upload(app, request, Some(session)).await
}

async fn upload(app: App, request: Request, manager: Option<Session>) -> ApiResult<Json<Value>> {
    let bytes = file_bytes(request, &app).await?;
    // The multipart stream can outlive setup or a manager's authorization.
    // Check again under the same locks used by initialization before publishing.
    let _media = app.media_lock.lock().await;
    if manager.is_none() {
        super::require_new_install(&app, &app.db()?)?;
    }
    let icons = spawn_blocking(move || Icons::render(photos::decode(&bytes)?)).await??;
    let _config = app.config_lock.lock().await;
    match &manager {
        Some(session) if !session.active_manager() => {
            return Err(ApiError::forbidden("Manager access is required"));
        }
        None => super::require_new_install(&app, &app.db()?)?,
        _ => {}
    }
    icons.save(&app.data, true)?;
    let mut paths = paths();
    if manager.is_some() {
        let mut config = app.raw_config();
        super::branding::merge(&mut config, &paths)?;
        app.save_config(&config)?;
    }
    paths["success"] = json!(true);
    Ok(Json(paths))
}
