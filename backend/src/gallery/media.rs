//! Shared compact and expanded wire formats for the live API and static export.
use crate::{ApiResult, encoded, row_json};
use rusqlite::Connection;
use serde_json::{Value, json};

fn title(image: &Value) -> String {
    if let Some(label) = image["title"].as_str().filter(|s| !s.is_empty()) {
        return label.to_owned();
    }
    let filename = image["filename"].as_str().unwrap_or_default();
    let stem = filename.rsplit_once('.').map_or(filename, |(stem, _)| stem);
    stem.replace(['-', '_'], " ")
}

pub fn media_response(image: &Value, downloads: bool) -> Value {
    let album = image["album"].as_str().unwrap_or_default();
    let filename = image["filename"].as_str().unwrap_or_default();
    let video = image["media_type"] == "video";
    let preview = if video {
        filename
            .rsplit_once('.')
            .map(|(stem, _)| format!("{stem}.jpg"))
    } else {
        None
    };
    let asset = format!(
        "{}/{}",
        encoded(album),
        encoded(preview.as_deref().unwrap_or(filename))
    );
    let mut media = json!({
        "id": format!("{album}/{filename}"),
        "album": album,
        "title": title(image),
        "thumbnail": format!("/optimized/thumbnail/{asset}"),
        "modal": format!("/optimized/modal/{asset}"),
        "download": if video || !downloads { String::new() } else { format!("/optimized/download/{asset}") },
        "downloads_enabled": downloads,
        "sort_order": image["sort_order"],
        "media_type": if video { "video" } else { "photo" },
    });
    if let Some(text) = image["description"].as_str().filter(|s| !s.is_empty()) {
        media["description"] = json!(text);
    }
    media
}

// frontend/src/utils/photoHelpers.ts reads the optional album before the two flags.
fn compact(image: &Value, downloads: bool, homepage: bool) -> Value {
    let mut row = Vec::with_capacity(if homepage { 6 } else { 5 });
    row.push(image["filename"].clone());
    row.push(json!(title(image)));
    if homepage {
        row.push(image["album"].clone());
    }
    row.push(json!(i32::from(image["media_type"] == "video")));
    row.push(json!(
        image["description"].as_str().filter(|s| !s.is_empty())
    ));
    row.push(json!(i32::from(downloads)));
    Value::Array(row)
}

pub(super) fn album_photos(
    db: &Connection,
    album: &str,
    downloads: bool,
    compact_rows: bool,
) -> ApiResult<Value> {
    let mut stmt = db.prepare(
        "SELECT album, filename, title, description, media_type, sort_order
         FROM image_metadata WHERE album = ?1
         ORDER BY sort_order IS NULL, sort_order, filename",
    )?;
    let rows = stmt.query_map([album], |row| {
        let image = row_json(row)?;
        Ok(if compact_rows {
            compact(&image, downloads, false)
        } else {
            media_response(&image, downloads)
        })
    })?;
    Ok(Value::Array(rows.collect::<Result<Vec<_>, _>>()?))
}

pub fn album_json(db: &Connection, album: &str, downloads: bool) -> ApiResult<Value> {
    album_photos(db, album, downloads, true)
}

pub(super) fn homepage_photos(db: &Connection, compact_rows: bool) -> ApiResult<Vec<Value>> {
    let mut stmt = db.prepare(&format!(
        "SELECT im.album, im.filename, im.title, im.description, im.media_type, im.sort_order, a.downloads_enabled
         FROM image_metadata im JOIN albums a ON im.album = a.name
         WHERE {} AND a.show_on_homepage = 1
         ORDER BY a.sort_order IS NULL, a.sort_order, a.name, im.sort_order IS NULL, im.sort_order, im.filename",
        super::VISIBLE
    ))?;
    let photos = stmt.query_map([], |row| {
        let image = row_json(row)?;
        let downloads = row.get::<_, bool>("downloads_enabled")?;
        Ok(if compact_rows {
            compact(&image, downloads, true)
        } else {
            media_response(&image, downloads)
        })
    })?;
    Ok(photos.collect::<Result<Vec<_>, _>>()?)
}

pub fn homepage_json(db: &Connection, shuffle: bool) -> ApiResult<Value> {
    let mut data = json!({"shuffle": shuffle});
    data["photos"] = Value::Array(homepage_photos(db, true)?);
    Ok(data)
}
