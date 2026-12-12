//! Metadata from original media. Opening the file requires both a matching
//! database record and access to that item, even for manager sessions.
use super::{AccessQuery, album_name};
use crate::{
    ApiError, ApiResult, App, Session,
    access::{self, Media},
    safe_path, valid_name,
};
use axum::{
    Extension, Json,
    extract::{Path, Query, State},
};
use chrono::NaiveDateTime;
use exif::{Exif, In, Tag, Value as TagValue};
use serde_json::{Value, json};
use std::{
    fs::File,
    io::{BufRead, BufReader},
    path::PathBuf,
};
use tokio::{sync::Semaphore, task::spawn_blocking};

// Bound the number of parallel file parsers and ffprobe child processes.
static METADATA_SLOTS: Semaphore = Semaphore::const_new(4);

fn original(
    app: &App,
    session: &Session,
    key: Option<&str>,
    album: &str,
    filename: &str,
    video: bool,
) -> ApiResult<PathBuf> {
    let album = album_name(album)?;
    if !valid_name(filename) {
        return Err(ApiError::bad("Invalid album or filename"));
    }
    let (kind, missing) = if video {
        if !crate::albums::is_video(filename) {
            return Err(ApiError::bad("Invalid video file"));
        }
        ("video", "Video not found")
    } else {
        if !filename.rsplit_once('.').is_some_and(|(_, ext)| {
            matches!(
                ext.to_ascii_lowercase().as_str(),
                "jpg" | "jpeg" | "png" | "gif"
            )
        }) {
            return Err(ApiError::bad("Invalid image file"));
        }
        ("photo", "Image not found")
    };
    let db = app.db()?;
    let tx = db.unchecked_transaction()?;
    if !tx
        .prepare("SELECT 1 FROM albums WHERE name = ?1")?
        .exists([album])?
    {
        return Err(ApiError::not_found(missing));
    }
    if !access::allowed(
        &tx,
        session,
        album,
        key,
        video.then_some(Media::Video(filename)),
    )? {
        return Err(ApiError::forbidden("Access denied"));
    }
    if !tx
        .prepare(
            "SELECT 1 FROM image_metadata WHERE album = ?1 AND filename = ?2 AND media_type = ?3",
        )?
        .exists([album, filename, kind])?
    {
        return Err(ApiError::not_found(missing));
    }
    let path = safe_path(&app.data, &["photos", album, filename])
        .map_err(|_| ApiError::not_found(missing))?;
    if !path.is_file() {
        return Err(ApiError::not_found(missing));
    }
    Ok(path)
}

fn field(exif: &Exif, tag: Tag) -> Option<&TagValue> {
    Some(&exif.get_field(tag, In::PRIMARY)?.value)
}

fn text(exif: &Exif, tag: Tag) -> Option<&str> {
    let TagValue::Ascii(values) = field(exif, tag)? else {
        return None;
    };
    let value = std::str::from_utf8(values.first()?).ok()?.trim();
    (!value.is_empty() && value.len() <= 512).then_some(value)
}

fn number(exif: &Exif, tag: Tag) -> Option<f64> {
    let value = field(exif, tag)?;
    let number = match value {
        TagValue::Rational(values) => values.first()?.to_f64(),
        _ => f64::from(value.get_uint(0)?),
    };
    (number > 0.0 && number.is_finite()).then_some(number)
}

fn coordinate(exif: &Exif, tag: Tag, reference: Tag) -> Option<([f64; 3], &str, f64)> {
    let TagValue::Rational(values) = field(exif, tag)? else {
        return None;
    };
    let [deg, min, sec] = values.as_slice() else {
        return None;
    };
    let coords = [deg.to_f64(), min.to_f64(), sec.to_f64()];
    let [deg, min, sec] = coords;
    let direction = text(exif, reference)?;
    let (sign, max) = match (tag, direction) {
        (Tag::GPSLatitude, "N") => (1.0, 90.0),
        (Tag::GPSLatitude, "S") => (-1.0, 90.0),
        (Tag::GPSLongitude, "E") => (1.0, 180.0),
        (Tag::GPSLongitude, "W") => (-1.0, 180.0),
        _ => return None,
    };
    let decimal = deg + min / 60.0 + sec / 3600.0;
    (decimal.is_finite() && decimal <= max && min < 60.0 && sec < 60.0).then_some((
        coords,
        direction,
        sign * decimal,
    ))
}

fn details(exif: &Exif, manager: bool) -> Value {
    let mut output = json!({});
    for (name, tag) in [
        ("Make", Tag::Make),
        ("Model", Tag::Model),
        ("LensModel", Tag::LensModel),
    ] {
        if let Some(label) = text(exif, tag) {
            output[name] = json!(label);
        }
    }
    for (name, tag) in [
        ("FocalLength", Tag::FocalLength),
        ("FNumber", Tag::FNumber),
        ("ExposureTime", Tag::ExposureTime),
    ] {
        if let Some(value) = number(exif, tag) {
            output[name] = json!(value);
        }
    }
    if let Some(iso) = [Tag::ISOSpeed, Tag::PhotographicSensitivity]
        .into_iter()
        .find_map(|tag| field(exif, tag)?.get_uint(0))
    {
        output["ISO"] = json!(iso);
    }
    if let Some(raw) = text(exif, Tag::DateTimeOriginal)
        && let Ok(date) = NaiveDateTime::parse_from_str(raw, "%Y:%m:%d %H:%M:%S")
    {
        // Cameras commonly store local time without a zone. Preserve the calendar date.
        output["DateTimeOriginal"] = json!(date.format("%Y-%m-%dT%H:%M:%S").to_string());
    }
    if manager {
        for (name, attr, tag, reference) in [
            (
                "latitude",
                "GPSLatitude",
                Tag::GPSLatitude,
                Tag::GPSLatitudeRef,
            ),
            (
                "longitude",
                "GPSLongitude",
                Tag::GPSLongitude,
                Tag::GPSLongitudeRef,
            ),
        ] {
            if let Some((dms, direction, decimal)) = coordinate(exif, tag, reference) {
                output[name] = json!(decimal);
                output[attr] = json!(dms);
                output[format!("{attr}Ref")] = json!(direction);
            }
        }
    }
    output
}

fn read_exif(file: File, manager: bool) -> ApiResult<Value> {
    let mut reader = BufReader::new(file);
    let signature = reader.fill_buf()?;
    // GIF has no standard EXIF container. Reject disguised TIFF files, which
    // would otherwise be read into memory in their entirety by the parser.
    if signature.starts_with(b"\xff\xd8") || signature.starts_with(b"\x89PNG\r\n\x1a\n") {
        match exif::Reader::new()
            .continue_on_error(true)
            .read_from_container(&mut reader)
            .or_else(|error| error.distill_partial_result(|_| {}))
        {
            Ok(exif) => return Ok(details(&exif, manager)),
            Err(exif::Error::Io(error)) => return Err(error.into()),
            Err(_) => {}
        }
    }
    Ok(json!({"message": "No EXIF data found"}))
}

pub(super) async fn photo(
    State(app): State<App>,
    Extension(session): Extension<Session>,
    Path((album, filename)): Path<(String, String)>,
    Query(query): Query<AccessQuery>,
) -> ApiResult<Json<Value>> {
    let permit = METADATA_SLOTS
        .acquire()
        .await
        .map_err(|_| ApiError::internal("Metadata unavailable"))?;
    spawn_blocking(move || {
        let _permit = permit;
        let path = original(
            &app,
            &session,
            query.key.as_deref(),
            &album,
            &filename,
            false,
        )?;
        read_exif(File::open(path)?, session.manager().is_ok()).map(Json)
    })
    .await?
}

pub(super) async fn video(
    State(app): State<App>,
    Extension(session): Extension<Session>,
    Path((album, filename)): Path<(String, String)>,
    Query(query): Query<AccessQuery>,
) -> ApiResult<Json<Value>> {
    let _permit = METADATA_SLOTS
        .acquire()
        .await
        .map_err(|_| ApiError::internal("Metadata unavailable"))?;
    let path = spawn_blocking(move || {
        original(
            &app,
            &session,
            query.key.as_deref(),
            &album,
            &filename,
            true,
        )
    })
    .await??;
    let info = crate::video::probe(&path)
        .await
        .map_err(|_| ApiError::internal("Failed to read video metadata"))?;
    Ok(Json(json!({
        "width": info.width, "height": info.height, "duration": info.duration, "rotation": info.rotation
    })))
}
