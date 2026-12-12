//! Generate social previews from authorized, indexed gallery media only.
use super::{album_exists, live_link, notify_event};
use crate::{ApiError, ApiResult, App, Session, access, gallery::VISIBLE, rows, safe_path};
use axum::{
    Extension,
    extract::{Path, Query, State},
    http::{HeaderMap, Method, header::CONTENT_TYPE},
    response::{IntoResponse, Response},
};
use image::{
    DynamicImage, ImageDecoder, ImageReader, Limits, Pixel, Rgba, RgbaImage,
    codecs::jpeg::JpegEncoder,
    imageops::{FilterType, overlay},
};
use rusqlite::Connection;
use serde::Deserialize;
use serde_json::{Value, json};
use std::{fs::File, io::BufReader, path::Path as FsPath};
use tokio::sync::Semaphore;

const WIDTH: u32 = 1200;
const HEIGHT: u32 = 630;
const AVATAR: u32 = 120;
const BORDER: u32 = 6;
// Each job may need to decode an original photograph when optimized files
// are still being generated. Bound memory use even across simultaneous albums.
static RENDER_SLOTS: Semaphore = Semaphore::const_new(2);

#[derive(Deserialize)]
pub(super) struct AlbumQuery {
    key: Option<String>,
}

enum Scope {
    Album {
        name: String,
        session: Box<Session>,
        key: Option<String>,
    },
    Homepage,
    Shared {
        key: String,
        notify: bool,
    },
}

pub(super) async fn album(
    State(app): State<App>,
    Extension(session): Extension<Session>,
    Path(name): Path<String>,
    Query(query): Query<AlbumQuery>,
) -> ApiResult<Response> {
    render(
        app,
        Scope::Album {
            name,
            session: Box::new(session),
            key: query.key,
        },
    )
    .await
}

pub(super) async fn homepage(State(app): State<App>) -> ApiResult<Response> {
    render(app, Scope::Homepage).await
}

pub(super) async fn shared(
    State(app): State<App>,
    Path(key): Path<String>,
    method: Method,
    headers: HeaderMap,
) -> ApiResult<Response> {
    if !access::valid_key(&key) {
        return Err(ApiError::not_found("Invalid share link"));
    }
    let notify =
        method == Method::GET && !headers.get("x-meta-injection").is_some_and(|v| v == "true");
    render(app, Scope::Shared { key, notify }).await
}

fn unavailable() -> ApiError {
    ApiError::not_found("No preview available")
}

fn album_media(db: &Connection, album: &str) -> ApiResult<Vec<Value>> {
    rows(
        db,
        "SELECT album, filename, media_type FROM image_metadata WHERE album = ?
              ORDER BY sort_order IS NULL, sort_order, filename LIMIT 4",
        [album],
    )
}

fn homepage_media(db: &Connection) -> ApiResult<Vec<Value>> {
    rows(
        db,
        &format!(
            "SELECT m.album, m.filename, m.media_type FROM image_metadata m
         JOIN albums a ON a.name = m.album
         WHERE a.name <> 'homepage' AND a.show_on_homepage = 1 AND {VISIBLE}
         ORDER BY a.sort_order IS NULL, a.sort_order, a.name,
                  m.sort_order IS NULL, m.sort_order, m.filename LIMIT 4"
        ),
        [],
    )
}

fn shared_media(db: &Connection, key: &str) -> ApiResult<(String, Vec<Value>)> {
    let link = live_link(db, key)?;
    let album = link["album"].as_str().ok_or_else(unavailable)?;
    let media = if link["video_id"].is_null() {
        album_media(db, album)?
    } else {
        // A scoped key may show only the poster of its original video. A
        // legacy JPEG with the same stem is ambiguous and cannot be used.
        let video = link["video_filename"].as_str().ok_or_else(unavailable)?;
        if !access::unique_poster(db, album, video)? {
            return Err(unavailable());
        }
        vec![json!({"album": album, "filename": video, "media_type": "video"})]
    };
    Ok((album.to_owned(), media))
}

fn open_asset(data: &FsPath, parts: &[&str]) -> Option<File> {
    let file = safe_path(data, parts).ok()?;
    if !file.is_file() {
        return None;
    }
    File::open(file).ok()
}

fn open_media(data: &FsPath, item: &Value) -> Option<File> {
    let album = item["album"].as_str()?;
    let name = item["filename"].as_str()?;
    let video = item["media_type"] == "video";
    let poster;
    let filename = if video {
        let (stem, _) = name.rsplit_once('.')?;
        poster = format!("{stem}.jpg");
        &poster
    } else {
        name
    };
    for size in ["thumbnail", "modal"] {
        if let Some(file) = open_asset(data, &["optimized", size, album, filename]) {
            return Some(file);
        }
    }
    if video {
        return None;
    }
    open_asset(data, &["photos", album, filename])
}

struct Assets {
    files: Vec<File>,
    avatar: Option<File>,
    notification: Option<String>,
}

fn prepare(app: &App, scope: Scope) -> ApiResult<Assets> {
    let mut db = app.db()?;
    let tx = db.transaction()?;
    let mut notification = None;
    let media = match scope {
        Scope::Album { name, session, key } => {
            if !access::allowed(&tx, &session, &name, key.as_deref(), None)? {
                return Err(if album_exists(&tx, &name)? {
                    ApiError::forbidden("Access denied")
                } else {
                    ApiError::not_found("Album not found")
                });
            }
            album_media(&tx, &name)?
        }
        Scope::Homepage => homepage_media(&tx)?,
        Scope::Shared { key, notify } => {
            let (album, media) = shared_media(&tx, &key)?;
            if notify {
                notification = Some(album);
            }
            media
        }
    };

    let files: Vec<_> = media
        .iter()
        .filter_map(|item| open_media(&app.data, item))
        .collect();
    if files.is_empty() {
        return Err(unavailable());
    }
    let config = app.config();
    let avatar = config["branding"]["avatarPath"]
        .as_str()
        .filter(|path| !path.is_empty())
        .unwrap_or("/photos/avatar.png")
        .strip_prefix("/photos/")
        .and_then(|name| open_asset(&app.data, &["photos", name]));
    Ok(Assets {
        files,
        avatar,
        notification,
    })
}

async fn render(app: App, scope: Scope) -> ApiResult<Response> {
    let slot = RENDER_SLOTS
        .acquire()
        .await
        .map_err(|_| ApiError::internal("Preview service unavailable"))?;
    // Open handles while gallery files are stable, then release the mutation
    // lock before decoding. A concurrent rename cannot substitute another file.
    let guard = app.media_lock.clone().lock_owned().await;
    let state = app.clone();
    let (bytes, notification) = tokio::task::spawn_blocking(move || {
        let _slot = slot;
        let assets = prepare(&state, scope)?;
        drop(guard);
        let jpeg = compose(assets.files, assets.avatar)?;
        Ok::<_, ApiError>((jpeg, assets.notification))
    })
    .await??;
    if let Some(album) = notification {
        notify_event(app, "shareLinkShared", json!({"albumName": album}));
    }
    Ok(([(CONTENT_TYPE, "image/jpeg")], bytes).into_response())
}

// Only decode one original at a time and apply EXIF rotation before cropping.
// Crop before scaling so even long, narrow images have bounded intermediates.
fn decode(file: File) -> Option<DynamicImage> {
    let mut reader = ImageReader::new(BufReader::new(file))
        .with_guessed_format()
        .ok()?;
    let mut limits = Limits::default();
    limits.max_alloc = Some(256 << 20);
    limits.max_image_width = Some(32768);
    limits.max_image_height = Some(32768);
    reader.limits(limits);
    let mut decoder = reader.into_decoder().ok()?;
    let (w, h) = decoder.dimensions();
    if w == 0
        || h == 0
        || decoder.total_bytes() > 256 << 20
        || u64::from(w) * u64::from(h) > 64_000_000
    {
        return None;
    }
    let orientation = decoder.orientation().ok();
    let mut image = DynamicImage::from_decoder(decoder).ok()?;
    if let Some(orientation) = orientation {
        image.apply_orientation(orientation);
    }
    Some(image)
}

fn cover(image: DynamicImage, width: u32, height: u32) -> RgbaImage {
    let (w, h) = (image.width(), image.height());
    let crop_w = w.min((h * width / height).max(1));
    let crop_h = h.min((w * height / width).max(1));
    let centered = if crop_w == w && crop_h == h {
        image
    } else {
        image.crop_imm((w - crop_w) / 2, (h - crop_h) / 2, crop_w, crop_h)
    };
    centered
        .resize_exact(width, height, FilterType::Triangle)
        .into_rgba8()
}

fn draw_avatar(grid: &mut RgbaImage, image: DynamicImage) {
    let inner = AVATAR - 2 * BORDER;
    let face = cover(image, inner, inner);
    let radius = AVATAR as f32 / 2.0;
    for y in 0..AVATAR {
        for x in 0..AVATAR {
            let d = (x as f32 + 0.5 - radius).hypot(y as f32 + 0.5 - radius);
            let edge = radius + 0.5 - d;
            if edge <= 0.0 {
                continue;
            }
            let mut pixel = Rgba([255, 255, 255, 255]);
            if edge > BORDER as f32 {
                let mut color = *face.get_pixel(x - BORDER, y - BORDER);
                color[3] = (color[3] as f32 * (edge - BORDER as f32).min(1.0)) as u8;
                pixel.blend(&color);
            }
            pixel[3] = (255.0 * edge.min(1.0)) as u8;
            grid.get_pixel_mut(20 + x, HEIGHT - 20 - AVATAR + y)
                .blend(&pixel);
        }
    }
}

fn cell(count: usize, index: usize) -> (u32, u32, u32, u32) {
    let width = if count == 1 { WIDTH } else { WIDTH / 2 };
    let height = if count < 3 || (count == 3 && index == 0) {
        HEIGHT
    } else {
        HEIGHT / 2
    };
    let left = if count == 3 && index == 2 {
        width
    } else {
        index as u32 % 2 * width
    };
    let top = if index >= 2 { height } else { 0 };
    (left, top, width, height)
}

fn compose(files: Vec<File>, avatar: Option<File>) -> ApiResult<Vec<u8>> {
    let mut grid = RgbaImage::from_pixel(WIDTH, HEIGHT, Rgba([20, 20, 20, 255]));
    let count = files.len();
    let mut rendered = false;
    for (index, file) in files.into_iter().enumerate() {
        let Some(image) = decode(file) else { continue };
        let (x, y, width, height) = cell(count, index);
        let tile = cover(image, width, height);
        overlay(&mut grid, &tile, x.into(), y.into());
        rendered = true;
    }
    if !rendered {
        return Err(unavailable());
    }
    if let Some(image) = avatar.and_then(decode) {
        draw_avatar(&mut grid, image);
    }
    let rgb = DynamicImage::ImageRgba8(grid).into_rgb8();
    let mut jpeg = Vec::new();
    JpegEncoder::new_with_quality(&mut jpeg, 90)
        .encode_image(&rgb)
        .map_err(|_| ApiError::internal("Failed to generate preview grid"))?;
    Ok(jpeg)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn gallery_order_and_folder_visibility_are_respected() {
        let db = Connection::open_in_memory().unwrap();
        db.execute_batch(include_str!("../schema/tables.sql"))
            .unwrap();
        db.execute_batch(
            "INSERT INTO album_folders(id,name,published) VALUES (1,'Hidden',0);
             INSERT INTO albums(name,published,show_on_homepage,folder_id) VALUES
             ('Public',1,1,NULL),('Private',0,1,NULL),('Off homepage',1,0,NULL),
             ('Hidden album',1,1,1),('homepage',1,1,NULL);
             INSERT INTO image_metadata(album,filename,sort_order)
               SELECT name,'first.jpg',0 FROM albums;
             INSERT INTO image_metadata(album,filename,sort_order) VALUES
             ('Public','z.jpg',1),('Public','a.jpg',NULL),('Public','b.jpg',2),('Public','c.jpg',2);",
        ).unwrap();
        let rows = homepage_media(&db).unwrap();
        assert_eq!(rows, album_media(&db, "Public").unwrap());
        assert_eq!(
            rows.iter()
                .map(|row| row["filename"].as_str().unwrap())
                .collect::<Vec<_>>(),
            ["first.jpg", "z.jpg", "b.jpg", "c.jpg"]
        );
    }

    #[test]
    fn grid_cells_fill_all_four_layouts_without_overlap() {
        for count in 1..=4 {
            let mut area = 0;
            for index in 0..count {
                let (x, y, w, h) = cell(count, index);
                assert!(x + w <= WIDTH && y + h <= HEIGHT);
                area += w * h;
                for previous in 0..index {
                    let (a, b, c, d) = cell(count, previous);
                    assert!(x + w <= a || a + c <= x || y + h <= b || b + d <= y);
                }
            }
            assert_eq!(area, WIDTH * HEIGHT);
        }
    }

    #[test]
    fn circular_avatar_uses_a_white_border_and_preserves_corners() {
        let background = Rgba([10, 20, 30, 255]);
        let mut grid = RgbaImage::from_pixel(WIDTH, HEIGHT, background);
        let color = Rgba([80, 0, 150, 255]);
        draw_avatar(
            &mut grid,
            DynamicImage::ImageRgba8(RgbaImage::from_pixel(5, 3, color)),
        );
        assert_eq!(*grid.get_pixel(20, HEIGHT - 140), background);
        assert_eq!(*grid.get_pixel(80, HEIGHT - 138), Rgba([255; 4]));
        assert_eq!(*grid.get_pixel(80, HEIGHT - 80), color);
    }

    #[cfg(unix)]
    #[test]
    fn never_follow_symlinks_or_use_an_original_as_a_video_poster() {
        let tmp = tempfile::tempdir().unwrap();
        let data = tmp.path();
        std::fs::create_dir_all(data.join("photos/album")).unwrap();
        std::fs::write(data.join("photos/album/clip.jpg"), b"original").unwrap();
        std::fs::create_dir_all(data.join("optimized/thumbnail")).unwrap();
        std::os::unix::fs::symlink(
            data.join("photos/album"),
            data.join("optimized/thumbnail/album"),
        )
        .unwrap();
        let video = json!({"album":"album","filename":"clip.mp4","media_type":"video"});
        assert!(open_media(data, &video).is_none());
    }
}
