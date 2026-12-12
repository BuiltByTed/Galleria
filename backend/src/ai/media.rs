//! Snapshot the registered item before calling the provider. Both the input
//! and the stored title are checked again before accepting the result.

use std::{
    fs,
    path::{Path, PathBuf},
    time::SystemTime,
};

use axum::http::StatusCode;
use rusqlite::{Connection, OptionalExtension, Row, params};

use crate::{ApiError, ApiResult, App, albums, photos, safe_path, valid_name};

#[derive(Debug, Clone, PartialEq)]
pub(super) struct Media {
    id: i64,
    pub album: String,
    pub filename: String,
    pub title: Option<String>,
    kind: String,
}

#[derive(Debug, PartialEq)]
pub(super) struct Stamp {
    modified: SystemTime,
    length: u64,
    #[cfg(unix)]
    inode: u64,
}

impl Stamp {
    fn read(path: &Path) -> ApiResult<Self> {
        let meta = fs::symlink_metadata(path)
            .ok()
            .filter(|m| m.is_file())
            .ok_or_else(|| ApiError::not_found("Media not found"))?;
        Ok(Self {
            modified: meta.modified()?,
            length: meta.len(),
            #[cfg(unix)]
            inode: std::os::unix::fs::MetadataExt::ino(&meta),
        })
    }
}

pub(super) fn valid_media(album: &str, filename: &str) -> bool {
    [album, filename]
        .iter()
        .all(|name| valid_name(name) && !name.starts_with('.') && !name.contains(".."))
        && (albums::is_video(filename) || photos::is_image(filename))
}

impl Media {
    fn from_row(row: &Row<'_>) -> rusqlite::Result<Self> {
        Ok(Self {
            id: row.get(0)?,
            album: row.get(1)?,
            filename: row.get(2)?,
            title: row.get(3)?,
            kind: row.get(4)?,
        })
    }

    pub fn get(db: &Connection, album: &str, filename: &str) -> ApiResult<Self> {
        db.query_row(
            "SELECT id, album, filename, title, media_type FROM image_metadata
             WHERE album = ?1 AND filename = ?2",
            [album, filename],
            Self::from_row,
        )
        .optional()?
        .ok_or_else(|| ApiError::not_found("Media not found"))
    }

    pub fn pending(db: &Connection, force: bool) -> ApiResult<(Vec<Self>, usize)> {
        let mut stmt = db.prepare(
            "SELECT id, album, filename, title, media_type FROM image_metadata ORDER BY id",
        )?;
        let mut items = Vec::new();
        let mut skipped = 0;
        for row in stmt.query_map([], Self::from_row)? {
            let item = row?;
            if force || item.missing() {
                items.push(item);
            } else {
                skipped += 1;
            }
        }
        Ok((items, skipped))
    }

    pub fn missing(&self) -> bool {
        self.title.as_deref().is_none_or(|s| s.trim().is_empty())
    }

    fn original(&self, root: &Path) -> ApiResult<PathBuf> {
        if !valid_media(&self.album, &self.filename)
            || !matches!(self.kind.as_str(), "photo" | "video" | "image")
            || (self.kind == "video") != albums::is_video(&self.filename)
        {
            return Err(ApiError::bad("Invalid media type"));
        }
        safe_path(root, &["photos", &self.album, &self.filename])
    }

    fn unambiguous(&self, db: &Connection, original: &Path) -> ApiResult<bool> {
        let Some(key) = albums::poster_key(&self.filename) else {
            return Ok(true);
        };
        let directory = original
            .parent()
            .ok_or_else(|| ApiError::bad("Invalid media path"))?;
        if albums::poster_conflict(directory, &self.filename)? {
            return Ok(false);
        }
        if self.kind == "video" {
            return crate::access::unique_poster(db, &self.album, &self.filename);
        }
        // A video may be temporarily offline while its cached poster and
        // database row remain. Do not use that poster for a same-name JPEG.
        let mut query = db.prepare(
            "SELECT filename FROM image_metadata WHERE album = ?1 AND media_type = 'video'",
        )?;
        for row in query.query_map([&self.album], |row| row.get::<_, String>(0))? {
            if albums::poster_key(&row?).as_deref() == Some(key.as_str()) {
                return Ok(false);
            }
        }
        Ok(true)
    }

    fn input(&self, root: &Path, db: &Connection) -> ApiResult<(PathBuf, Stamp)> {
        let original = self.original(root)?;
        let stamp = Stamp::read(&original)?;
        let video = self.kind == "video";
        let poster = if video {
            let (stem, _) = self
                .filename
                .rsplit_once('.')
                .ok_or_else(|| ApiError::bad("Invalid video"))?;
            format!("{stem}.jpg")
        } else {
            self.filename.clone()
        };
        let thumb = safe_path(root, &["optimized", "thumbnail", &self.album, &poster])?;
        // A JPEG and video in a legacy gallery may share the very same
        // thumbnail. A fresh photo can be regenerated directly from its own
        // original, but never send video bytes or an ambiguous poster.
        let use_preview = Stamp::read(&thumb).is_ok_and(|s| video || s.modified >= stamp.modified)
            && self.unambiguous(db, &original)?;
        if video && !use_preview {
            return Err(ApiError::not_found("Video thumbnail not found"));
        }
        Ok((if use_preview { thumb } else { original }, stamp))
    }

    pub async fn thumbnail(&self, app: &App) -> ApiResult<(Vec<u8>, Stamp)> {
        let guard = app.media_lock.clone().lock_owned().await;
        let item = self.clone();
        let worker = app.clone();
        tokio::task::spawn_blocking(move || {
            let db = worker.db()?;
            if Self::get(&db, &item.album, &item.filename)? != item {
                return Err(ApiError::conflict("Media changed during generation"));
            }
            let (input, stamp) = item.input(&worker.data, &db)?;
            drop(db);
            // Stream the source through the bounded decoder, even if the
            // original is a large animation. Do not buffer the whole file.
            let image = photos::decode_file(&input)
                .map_err(|_| ApiError::new(StatusCode::BAD_GATEWAY, "Failed to generate title"))?;
            drop(guard);
            let jpeg = photos::jpeg(&image, 512, 85)?;
            Ok((jpeg, stamp))
        })
        .await?
    }

    pub fn save(
        &self,
        db: &Connection,
        root: &Path,
        stamp: &Stamp,
        title: &str,
    ) -> ApiResult<bool> {
        if Stamp::read(&self.original(root)?).as_ref().ok() != Some(stamp) {
            return Ok(false);
        }
        // SQLite IS handles both NULL and a specific previous title.
        let changed = db.execute(
            "UPDATE image_metadata SET title = ?1, updated_at = CURRENT_TIMESTAMP
             WHERE id = ?2 AND album = ?3 AND filename = ?4 AND title IS ?5 AND media_type = ?6",
            params![
                title,
                self.id,
                self.album,
                self.filename,
                self.title,
                self.kind
            ],
        )?;
        Ok(changed == 1)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn gallery() -> (tempfile::TempDir, Connection) {
        let root = tempfile::tempdir().unwrap();
        for dir in ["photos/A", "optimized/thumbnail/A"] {
            fs::create_dir_all(root.path().join(dir)).unwrap();
        }
        let db = Connection::open_in_memory().unwrap();
        db.execute_batch(
            "CREATE TABLE image_metadata(id INTEGER PRIMARY KEY, album TEXT, filename TEXT,
              title TEXT, media_type TEXT, updated_at TEXT);
             INSERT INTO image_metadata VALUES
              (1, 'A','lake.jpg',NULL,'photo',NULL), (2,'A','hike.mov','   ','video',NULL),
              (3,'A','snow.jpg','Existing','photo',NULL);",
        )
        .unwrap();
        (root, db)
    }

    #[test]
    fn user_edits_and_replaced_originals_win_over_generated_titles() {
        let (root, db) = gallery();
        let path = root.path().join("photos/A/lake.jpg");
        fs::write(&path, b"original").unwrap();
        let item = Media::get(&db, "A", "lake.jpg").unwrap();
        let (input, stamp) = item.input(root.path(), &db).unwrap();
        assert_eq!(input, path);
        assert!(
            item.save(&db, root.path(), &stamp, "A mountain lake")
                .unwrap()
        );
        assert!(!item.save(&db, root.path(), &stamp, "Late answer").unwrap());
        let current = Media::get(&db, "A", "lake.jpg").unwrap();
        assert_eq!(current.title.as_deref(), Some("A mountain lake"));
        fs::write(path, b"new file with different contents").unwrap();
        assert!(!current.save(&db, root.path(), &stamp, "Replaced").unwrap());
    }

    #[test]
    fn videos_require_unique_posters_and_registered_media_only() {
        let (root, db) = gallery();
        let poster = root.path().join("optimized/thumbnail/A/hike.jpg");
        fs::write(root.path().join("photos/A/hike.mov"), b"never upload this").unwrap();
        let item = Media::get(&db, "A", "hike.mov").unwrap();
        assert!(item.input(root.path(), &db).is_err());
        fs::write(&poster, b"poster").unwrap();
        assert_eq!(item.input(root.path(), &db).unwrap().0, poster);
        fs::write(root.path().join("photos/A/HIKE.JPG"), b"conflict").unwrap();
        assert!(item.input(root.path(), &db).is_err());
        assert_eq!(Media::pending(&db, false).unwrap().0.len(), 2);
        assert_eq!(Media::pending(&db, true).unwrap().0.len(), 3);
        assert!(Media::get(&db, "A", "hike.jpg").is_err());
    }

    #[test]
    fn a_missing_video_cannot_substitute_its_poster_for_a_photo() {
        let (root, db) = gallery();
        let original = root.path().join("photos/A/lake.jpg");
        fs::write(&original, b"landscape").unwrap();
        fs::write(
            root.path().join("optimized/thumbnail/A/lake.jpg"),
            b"video poster",
        )
        .unwrap();
        db.execute(
            "INSERT INTO image_metadata VALUES(4,'A','lake.mov',NULL,'video',NULL)",
            [],
        )
        .unwrap();
        let item = Media::get(&db, "A", "lake.jpg").unwrap();
        assert_eq!(item.input(root.path(), &db).unwrap().0, original);
    }

    #[cfg(unix)]
    #[test]
    fn neither_an_original_nor_its_poster_may_be_a_symlink() {
        use std::os::unix::fs::symlink;
        let (root, db) = gallery();
        let item = Media::get(&db, "A", "hike.mov").unwrap();
        let movie = root.path().join("photos/A/hike.mov");
        let poster = root.path().join("optimized/thumbnail/A/hike.jpg");
        let private = root.path().join("private.jpg");
        fs::write(&private, b"private").unwrap();
        symlink(&private, &movie).unwrap();
        assert!(item.input(root.path(), &db).is_err());
        fs::remove_file(&movie).unwrap();
        fs::write(&movie, b"video").unwrap();
        symlink(&private, &poster).unwrap();
        assert!(item.input(root.path(), &db).is_err());
    }

    #[test]
    fn rejects_untrusted_names() {
        for name in [
            "../file.jpg",
            ".hidden.jpg",
            "clip.exe",
            "test.js",
            "a/b.jpg",
        ] {
            assert!(!valid_media("A", name));
        }
        assert!(!valid_media("..", "photo.jpg"));
        assert!(valid_media("Holiday 2025", "sunset.JPEG"));
    }
}
