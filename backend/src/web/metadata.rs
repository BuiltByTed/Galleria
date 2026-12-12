//! Public link previews never inherit credentials from the visiting browser.
//! Reading SQLite here also avoids triggering view notifications on page load.
use crate::{ApiResult, App, access, encoded, gallery, row};
use rusqlite::Connection;
use serde_json::Value;

pub(super) struct Preview {
    pub title: String,
    pub description: String,
    pub url: String,
    pub image: String,
    pub grid: bool,
    pub article: bool,
}

fn count(db: &Connection, album: &str) -> ApiResult<Option<String>> {
    let n: i64 = db.query_row(
        "SELECT count(*) FROM image_metadata WHERE album = ?1",
        [album],
        |r| r.get(0),
    )?;
    Ok(match n {
        0 => None,
        1 => Some("1 item".to_owned()),
        _ => Some(format!("{n} items")),
    })
}

fn image(db: &Connection, album: &str, name: &str) -> ApiResult<Option<Value>> {
    let item = row(
        db,
        "SELECT album, filename, media_type, title FROM image_metadata
           WHERE album = ?1 AND filename = ?2",
        [album, name],
    )?;
    Ok(item.map(|item| gallery::media_response(&item, false)))
}

fn shared(db: &Connection, key: &str, api: &str, site: &str) -> ApiResult<Option<Preview>> {
    let Some(link) = access::share(db, key)? else {
        return Ok(None);
    };
    let Some(album) = link["album"].as_str() else {
        return Ok(None);
    };
    let (title, description) = if let Some(filename) = link["video_filename"].as_str() {
        // A video-only key reveals neither the size nor the name of its album.
        let Some(video) = image(db, album, filename)? else {
            return Ok(None);
        };
        (
            video["title"].as_str().unwrap_or("Shared video").to_owned(),
            "View this shared video.".to_owned(),
        )
    } else {
        let Some(count) = count(db, album)? else {
            return Ok(None);
        };
        (
            format!("{album} - Shared Album"),
            format!("View {count} in the shared album {album}."),
        )
    };
    Ok(Some(Preview {
        title,
        description,
        url: format!("{site}/shared/{key}"),
        image: format!("{api}/api/preview-grid/shared/{key}"),
        grid: true,
        article: true,
    }))
}

pub(super) fn load(
    app: &App,
    path: &[String],
    photo: Option<&str>,
    api: &str,
    site: &str,
) -> ApiResult<Option<Preview>> {
    let mut db = app.db()?;
    let tx = db.transaction()?;
    let (album, filename, video) = match path {
        [route, key] if route == "shared" => return shared(&tx, key, api, site),
        [route, album] if route == "album" => (album, photo.filter(|s| !s.is_empty()), false),
        [route, album, filename] if route == "video" => (album, Some(filename.as_str()), true),
        _ => return Ok(None),
    };
    if !access::published(&tx, album)? {
        return Ok(None);
    }
    let slug = encoded(album);
    let mut chars = album.chars();
    let mut label = chars
        .next()
        .map(|ch| ch.to_uppercase().to_string())
        .unwrap_or_default();
    label.push_str(chars.as_str());
    if let Some(name) = filename {
        if !crate::valid_name(name) {
            return Ok(None);
        }
        let Some(media) = image(&tx, album, name)? else {
            return Ok(None);
        };
        if video && media["media_type"] != "video" {
            return Ok(None);
        }
        let title = media["title"].as_str().unwrap_or(name);
        let Some(thumbnail) = media["thumbnail"].as_str() else {
            return Ok(None);
        };
        let file = encoded(name);
        let url = if video {
            format!("{site}/video/{slug}/{file}")
        } else {
            format!("{site}/album/{slug}?photo={file}")
        };
        return Ok(Some(Preview {
            title: format!("{title} - {label}"),
            description: format!("{title} from the {label} album."),
            url,
            image: format!("{api}{thumbnail}"),
            grid: false,
            article: true,
        }));
    }
    let Some(count) = count(&tx, album)? else {
        return Ok(None);
    };
    Ok(Some(Preview {
        title: label.clone(),
        description: format!("Explore {count} in the {label} album."),
        url: format!("{site}/album/{slug}"),
        image: format!("{api}/api/preview-grid/album/{slug}"),
        grid: true,
        article: false,
    }))
}
