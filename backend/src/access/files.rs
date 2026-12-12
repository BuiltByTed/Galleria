use crate::{ApiError, ApiResult};
use axum::{
    body::Body,
    http::{HeaderMap, Method, StatusCode, header},
    response::Response,
};
use std::{
    fs::File,
    io::{ErrorKind, Seek, SeekFrom},
    path::Path,
};
use tokio::io::AsyncReadExt;
use tokio_util::io::ReaderStream;

pub(super) const NO_STORE: &str = "private, no-store";

/// A single inclusive byte range for seekable media. A suffix longer than
/// the file requests all available bytes. Multipart ranges aren't supported.
fn byte_range(value: &str, size: u64) -> Option<(u64, u64)> {
    let (unit, bytes) = value.split_once('=')?;
    if !unit.eq_ignore_ascii_case("bytes") || size == 0 {
        return None;
    }
    let (start, end) = bytes.split_once('-')?;
    if !start
        .bytes()
        .chain(end.bytes())
        .all(|ch| ch.is_ascii_digit())
    {
        return None;
    }
    if start.is_empty() {
        let suffix = end.parse::<u64>().ok()?;
        return (suffix > 0).then_some((size.saturating_sub(suffix), size - 1));
    }
    let start = start.parse::<u64>().ok()?;
    let end = if end.is_empty() {
        size - 1
    } else {
        end.parse::<u64>().ok()?.min(size - 1)
    };
    (start <= end).then_some((start, end))
}

pub(super) fn open(path: &Path) -> ApiResult<File> {
    if !path.symlink_metadata().is_ok_and(|meta| meta.is_file()) {
        return Err(ApiError::not_found("Media not found"));
    }
    File::open(path).map_err(|err| match err.kind() {
        ErrorKind::NotFound | ErrorKind::NotADirectory => ApiError::not_found("Media not found"),
        _ => err.into(),
    })
}

fn mime(path: &Path) -> &'static str {
    match path.extension().and_then(|ext| ext.to_str()) {
        Some("ts") => "video/mp2t",
        Some("m3u8") => "application/vnd.apple.mpegurl",
        _ => mime_guess::from_path(path)
            .first_raw()
            .unwrap_or("application/octet-stream"),
    }
}

/// Stream from the same descriptor used for stat and seek. Never load full
/// movies into memory, even for concurrent requests or cancelled downloads.
pub(super) fn serve(
    path: &Path,
    method: &Method,
    headers: &HeaderMap,
    cache: &str,
) -> ApiResult<Response> {
    let mut file = open(path)?;
    let meta = file.metadata()?;
    let size = meta.len();
    let modified = meta
        .modified()?
        .duration_since(std::time::UNIX_EPOCH)
        .unwrap_or_default();
    let tag = format!("\"{size:x}-{:x}\"", modified.as_nanos());
    let mut response = Response::builder()
        .header(header::CACHE_CONTROL, cache)
        .header(header::ACCEPT_RANGES, "bytes")
        .header(header::CONTENT_TYPE, mime(path))
        .header(header::X_CONTENT_TYPE_OPTIONS, "nosniff");

    if cache != NO_STORE {
        response = response.header(header::ETAG, &tag);
        if headers
            .get(header::IF_NONE_MATCH)
            .and_then(|v| v.to_str().ok())
            .is_some_and(|tags| {
                tags.split(',')
                    .any(|value| value.trim() == tag || value.trim() == "*")
            })
        {
            return response
                .status(StatusCode::NOT_MODIFIED)
                .body(Body::empty())
                .map_err(|_| ApiError::internal("Invalid media headers"));
        }
    }

    let mut length = size;
    if let Some(range) = headers.get(header::RANGE)
        && headers
            .get(header::IF_RANGE)
            .is_none_or(|validator| validator == tag.as_str())
    {
        let requested = range
            .to_str()
            .ok()
            .and_then(|value| byte_range(value, size))
            .filter(|_| headers.get_all(header::RANGE).iter().count() == 1);
        let Some((start, end)) = requested else {
            return response
                .status(StatusCode::RANGE_NOT_SATISFIABLE)
                .header(header::CONTENT_RANGE, format!("bytes */{size}"))
                .header(header::CONTENT_LENGTH, 0)
                .body(Body::empty())
                .map_err(|_| ApiError::internal("Invalid byte range"));
        };
        response = response
            .status(StatusCode::PARTIAL_CONTENT)
            .header(header::CONTENT_RANGE, format!("bytes {start}-{end}/{size}"));
        length = end - start + 1;
        if start != 0 && *method != Method::HEAD {
            file.seek(SeekFrom::Start(start))?;
        }
    }
    let body = if *method == Method::HEAD {
        Body::empty()
    } else {
        let file = tokio::fs::File::from_std(file);
        Body::from_stream(ReaderStream::with_capacity(file.take(length), 64 * 1024))
    };
    response
        .header(header::CONTENT_LENGTH, length)
        .body(body)
        .map_err(|_| ApiError::internal("Invalid media headers"))
}
