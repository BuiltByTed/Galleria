use super::*;
use image::{GenericImageView, ImageBuffer, Rgba};
use std::io::Cursor;

fn photo() -> DynamicImage {
    DynamicImage::ImageRgba8(ImageBuffer::from_fn(16, 8, |x, y| {
        Rgba([x as u8, y as u8, 35, 255])
    }))
}

#[test]
fn valid_names_and_content_are_required() {
    for name in ["A photo.JPEG", "A.gif", "A.avif", "A.WebP", "A.png"] {
        assert!(is_image(name), "{name}");
    }
    for name in [
        ".jpeg",
        "../outside.jpg",
        "noextension",
        "bad.svg",
        "bad.gif.js",
        "A.mp4",
    ] {
        assert!(!is_image(name), "{name}");
    }
    assert!(decode(b"not an image").is_err());
    assert!(jpeg(&photo(), 0, 50).is_err());
}

#[test]
fn oversized_header_is_rejected_before_processing() {
    let mut encoded = Cursor::new(Vec::new());
    DynamicImage::new_rgb8(32_769, 1)
        .write_to(&mut encoded, ImageFormat::Png)
        .unwrap();
    assert!(decode(encoded.get_ref()).is_err());
}

#[test]
fn rotate_once_strip_exif_and_preserve_aspect_ratio() {
    let mut bytes = jpeg(&photo(), 4096, 85).unwrap();
    // APP1/TIFF with a single Orientation=6 tag (90 degrees clockwise).
    let exif = b"Exif\x00\x00II\x2a\x00\x08\x00\x00\x00\x01\x00\x12\x01\x03\x00\x01\x00\x00\x00\x06\x00\x00\x00\x00\x00\x00\x00";
    let mut segment = vec![0xff, 0xe1];
    segment.extend_from_slice(&((exif.len() as u16 + 2).to_be_bytes()));
    segment.extend_from_slice(exif);
    bytes.splice(2..2, segment);
    let original = decode(&bytes).unwrap();
    assert_eq!(original.dimensions(), (8, 16));
    let thumbnail = jpeg(&original, 6, 65).unwrap();
    assert_eq!(decode(&thumbnail).unwrap().dimensions(), (3, 6));
    assert!(!thumbnail.windows(4).any(|chunk| chunk == b"Exif"));
}

fn gallery() -> (tempfile::TempDir, App) {
    let dir = tempfile::tempdir().unwrap();
    let data = dir.path().join("data");
    for album in ["first", "second"] {
        let photos = data.join("photos").join(album);
        fs::create_dir_all(&photos).unwrap();
        photo().save(photos.join("sample.png")).unwrap();
    }
    let app = App::new(dir.path().to_owned(), data).unwrap();
    (dir, app)
}

#[tokio::test]
async fn bulk_jobs_scope_to_an_album_and_repair_missing_variants() {
    let (_root, app) = gallery();
    let run = |force| optimize_all(&app, Some("first"), force, Some(1), |_, _, _| {});
    assert_eq!(run(false).await.unwrap(), 1);
    assert_eq!(run(false).await.unwrap(), 0);
    let thumb = app.data.join("optimized/thumbnail/first/sample.png");
    let bytes = fs::read(&thumb).unwrap();
    assert_eq!(image::guess_format(&bytes).unwrap(), ImageFormat::Png);
    assert_eq!(decode(&bytes).unwrap().dimensions(), (16, 8));
    assert!(!app.data.join("optimized/thumbnail/second").exists());
    fs::remove_file(&thumb).unwrap();
    assert_eq!(run(false).await.unwrap(), 1);
    assert!(thumb.exists());
    fs::write(app.data.join("photos/first/sample.png"), "incomplete").unwrap();
    assert!(run(true).await.is_err());
    assert_eq!(fs::read(thumb).unwrap(), bytes);
}

#[tokio::test]
async fn a_bad_input_does_not_stop_the_batch_or_hide_the_error() {
    let (_root, app) = gallery();
    fs::write(app.data.join("photos/first/sample.png"), "broken").unwrap();
    let mut reports = Vec::new();
    let result = optimize_all(&app, None, false, Some(2), |done, total, label| {
        reports.push((done, total, label.to_owned()));
    })
    .await;
    assert!(result.is_err());
    assert_eq!(reports.len(), 2);
    assert_eq!((reports[1].0, reports[1].1), (2, 2));
    assert!(
        reports
            .iter()
            .any(|(_, _, label)| label == "Failed: first/sample.png")
    );
    assert!(app.data.join("optimized/modal/second/sample.png").is_file());
    assert!(!app.data.join("optimized/modal/first/sample.png").exists());
}

#[tokio::test]
async fn retry_reports_progress_and_preserves_format() {
    let (_root, app) = gallery();
    for ext in ["jpeg", "gif", "webp"] {
        let filename = format!("File.{ext}");
        let source = app.data.join("photos/first").join(&filename);
        photo().save(&source).unwrap();
        let mut states = vec![];
        optimize_one(&app, "first", &filename, |p| states.push(p))
            .await
            .unwrap();
        assert_eq!(states, [0, 33, 66, 100]);
        for size in ["thumbnail", "download", "modal"] {
            let file = app
                .data
                .join("optimized")
                .join(size)
                .join("first")
                .join(&filename);
            let bytes = fs::read(file).unwrap();
            assert_eq!(
                image::guess_format(&bytes).unwrap(),
                ImageFormat::from_path(&source).unwrap()
            );
        }
    }
}

#[tokio::test]
async fn do_not_replace_a_video_poster_or_publish_a_superseded_file() {
    let (_root, app) = gallery();
    let dir = app.data.join("photos/first");
    photo().save(dir.join("Clip.jpg")).unwrap();
    fs::write(dir.join("Clip.mp4"), "video").unwrap();
    let poster = app.data.join("optimized/thumbnail/first/Clip.jpg");
    fs::create_dir_all(poster.parent().unwrap()).unwrap();
    fs::write(&poster, "poster").unwrap();
    assert!(
        optimize_one(&app, "first", "Clip.jpg", |_| {})
            .await
            .is_err()
    );
    assert_eq!(fs::read(poster).unwrap(), b"poster");
    let result = optimize_one(&app, "first", "sample.png", |progress| {
        if progress == 33 {
            fs::remove_file(dir.join("sample.png")).unwrap();
        }
    })
    .await;
    assert!(result.is_err());
    assert!(
        !app.data
            .join("optimized/download/first/sample.png")
            .exists()
    );
}

#[cfg(unix)]
#[tokio::test]
async fn symlink_destination_is_never_written() {
    let (root, app) = gallery();
    let outside = root.path().join("outside");
    fs::create_dir(&outside).unwrap();
    let linked = outside.join("linked.png");
    std::os::unix::fs::symlink(app.data.join("photos/first/sample.png"), &linked).unwrap();
    assert!(decode_file(&linked).is_err());
    fs::remove_file(linked).unwrap();
    let dir = app.data.join("optimized/thumbnail");
    fs::create_dir_all(&dir).unwrap();
    std::os::unix::fs::symlink(&outside, dir.join("first")).unwrap();
    assert!(
        optimize_one(&app, "first", "sample.png", |_| {})
            .await
            .is_err()
    );
    assert_eq!(fs::read_dir(outside).unwrap().count(), 0);
}

#[test]
fn avif_roundtrip_when_ffmpeg_is_available() {
    if !std::process::Command::new("ffmpeg")
        .arg("-encoders")
        .output()
        .is_ok_and(|o| String::from_utf8_lossy(&o.stdout).contains("libaom-av1"))
    {
        return;
    }
    let mut output = NamedTempFile::new().unwrap();
    codecs::encode(
        &photo(),
        variants(&Value::Null)[0],
        ImageFormat::Avif,
        &mut output,
    )
    .unwrap();
    assert_eq!(decode_file(output.path()).unwrap().dimensions(), (16, 8));
}

#[test]
fn image_content_can_be_loaded_from_an_extensionless_staging_file() {
    let tmp = NamedTempFile::new().unwrap();
    let mut bytes = Cursor::new(Vec::new());
    photo().write_to(&mut bytes, ImageFormat::Png).unwrap();
    fs::write(tmp.path(), bytes.into_inner()).unwrap();
    assert_eq!(decode_file(tmp.path()).unwrap().dimensions(), (16, 8));
}
