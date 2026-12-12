//! Bound form fields in memory and stream the file to a private temporary.
//! The file lives outside individual albums so a rename cannot move it.
use super::{ApiError, ApiResult, albums, normalized_name, photos, safe_path};
use axum::extract::{Multipart, multipart::MultipartError};
use image::{ImageFormat, ImageReader};
use std::path::Path;
use tempfile::NamedTempFile;
use tokio::io::AsyncWriteExt;

pub(super) struct Incoming {
    pub(super) file: NamedTempFile,
    pub(super) filename: String,
    pub(super) language: String,
}

fn malformed(err: MultipartError) -> ApiError {
    ApiError::new(err.status(), "Invalid multipart upload")
}

pub(super) async fn read(data: &Path, mut form: Multipart, thumbnail: bool) -> ApiResult<Incoming> {
    let expected = if thumbnail { "thumbnail" } else { "photo" };
    let mut input = None;
    let mut language = "en".to_owned();
    let mut fields = 0;
    while let Some(mut field) = form.next_field().await.map_err(malformed)? {
        let key = field.name().unwrap_or_default();
        if key.is_empty() || key.len() > 100 {
            return Err(ApiError::bad("Invalid form field"));
        }
        let Some(name) = field.file_name() else {
            fields += 1;
            if fields > 10 {
                return Err(ApiError::bad("Too many form fields"));
            }
            let is_language = key == "language";
            let mut value = Vec::new();
            while let Some(chunk) = field.chunk().await.map_err(malformed)? {
                if value.len() + chunk.len() > 10 * 1024 {
                    return Err(ApiError::bad("Form field too large"));
                }
                value.extend_from_slice(&chunk);
            }
            if is_language
                && (1..=35).contains(&value.len())
                && value
                    .iter()
                    .all(|b| b.is_ascii_alphanumeric() || matches!(*b, b'-' | b'_'))
            {
                language =
                    String::from_utf8(value).map_err(|_| ApiError::bad("Invalid language"))?;
            }
            continue;
        };

        if key != expected || input.is_some() {
            return Err(ApiError::bad("Unexpected file field"));
        }
        let video = match field.content_type() {
            Some("image/jpeg" | "image/jpg" | "image/png" | "image/gif" | "image/webp") => false,
            Some(
                "video/mp4" | "video/quicktime" | "video/x-msvideo" | "video/x-matroska"
                | "video/webm",
            ) if !thumbnail => true,
            _ => return Err(ApiError::bad("Unsupported upload type")),
        };
        let filename = if thumbnail {
            // The original name is never used as a destination for a poster.
            String::new()
        } else {
            let filename = normalized_name(name)?;
            if video != albums::is_video(&filename) {
                return Err(ApiError::bad("Upload type does not match filename"));
            }
            filename
        };

        let file = tempfile::Builder::new()
            .prefix(".galleria-upload-")
            .tempfile_in(safe_path(data, &["photos"])?)?;
        let mut writer = tokio::fs::File::from_std(file.as_file().try_clone()?);
        let mut empty = true;
        while let Some(chunk) = field.chunk().await.map_err(malformed)? {
            if !chunk.is_empty() {
                writer.write_all(&chunk).await?;
                empty = false;
            }
        }
        writer.flush().await?;
        if empty {
            return Err(ApiError::bad("Empty file"));
        }
        input = Some((file, filename));
    }
    let (file, filename) = input.ok_or_else(|| ApiError::bad("No file uploaded"))?;
    Ok(Incoming {
        file,
        filename,
        language,
    })
}

pub(super) fn validate_image(path: &Path, filename: &str) -> ApiResult<()> {
    let expected =
        ImageFormat::from_path(filename).map_err(|_| ApiError::bad("Unknown image type"))?;
    let actual = ImageReader::open(path)?.with_guessed_format()?.format();
    if actual != Some(expected) {
        return Err(ApiError::bad("Image format does not match filename"));
    }
    photos::decode_file(path)?;
    Ok(())
}
