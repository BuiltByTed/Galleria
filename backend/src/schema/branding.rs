use crate::{ApiError, ApiResult, safe_path};
use image::{DynamicImage, ImageDecoder, ImageFormat, ImageReader, Limits, imageops::FilterType};
use serde_json::{Value, json};
use std::{fs, io::Write, path::Path};
use tempfile::NamedTempFile;

fn header_avatar(data: &Path) -> ApiResult<bool> {
    let source = safe_path(data, &["photos", "avatar.png"])?;
    if !source.try_exists()? {
        return Ok(false);
    }
    let target = safe_path(data, &["photos", "avatar-header.webp"])?;
    if target.try_exists()? {
        return Ok(true);
    }

    let mut reader = ImageReader::open(&source)?.with_guessed_format()?;
    let mut limits = Limits::default();
    limits.max_image_width = Some(8192);
    limits.max_image_height = Some(8192);
    limits.max_alloc = Some(128 * 1024 * 1024);
    reader.limits(limits);
    let mut decoder = reader.into_decoder().map_err(anyhow::Error::from)?;
    let orientation = decoder.orientation().map_err(anyhow::Error::from)?;
    let mut avatar = DynamicImage::from_decoder(decoder).map_err(anyhow::Error::from)?;
    avatar.apply_orientation(orientation);
    let header = avatar
        .resize_to_fill(80, 80, FilterType::Lanczos3)
        .into_rgba8();
    let mut output = NamedTempFile::new_in(data.join("photos"))?;
    header
        .write_to(&mut output, ImageFormat::WebP)
        .map_err(anyhow::Error::from)?;
    output.as_file().sync_all()?;
    output.persist(&target).map_err(|e| e.error)?;
    Ok(true)
}

fn update_config(data: &Path, edit: impl FnOnce(&mut Value)) -> ApiResult<()> {
    let path = safe_path(data, &["config.json"])?;
    if !path.try_exists()? {
        return Ok(());
    }
    let mut config: Value = serde_json::from_slice(&fs::read(&path)?)?;
    if !config.is_object() || (!config["branding"].is_null() && !config["branding"].is_object()) {
        return Err(ApiError::internal("Invalid gallery configuration"));
    }
    let original = config["branding"].clone();
    let mut branding = original.clone();
    edit(&mut branding);
    if original != branding {
        config["branding"] = branding;
        // Never expose partial JSON or make existing secrets world-readable.
        let mut output = NamedTempFile::new_in(data)?;
        serde_json::to_writer_pretty(&mut output, &config)?;
        output.write_all(b"\n")?;
        output.as_file().sync_all()?;
        output.persist(path).map_err(|e| e.error)?;
    }
    Ok(())
}

pub(super) fn migrate(data: &Path) -> ApiResult<()> {
    let avatar = header_avatar(data)?;
    update_config(data, |branding| {
        if let Some(blur) = branding.get_mut("headerBlur")
            && !blur.is_number()
        {
            *blur = json!(if blur.as_bool() == Some(true) { 10 } else { 0 });
        }
        if avatar {
            if branding["headerAvatarPath"]
                .as_str()
                .is_none_or(str::is_empty)
            {
                branding["headerAvatarPath"] = json!("/photos/avatar-header.webp");
            }
            if branding["avatarCacheBust"].is_null() || branding["avatarCacheBust"] == 0 {
                branding["avatarCacheBust"] = json!(chrono::Utc::now().timestamp_millis());
            }
        }
    })
}

/// Explicit maintenance command only. Routine startup preserves custom colors.
pub fn reset_colors(data: &Path) -> ApiResult<()> {
    update_config(data, |branding| {
        branding["primaryColor"] = json!("#4ade80");
        branding["secondaryColor"] = json!("#22c55e");
    })
}
