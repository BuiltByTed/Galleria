use super::*;
use serde_json::json;
use std::{process::Command, sync::Mutex};

fn setup() -> (TempDir, App) {
    let temp = tempfile::tempdir().unwrap();
    let app = App::new(temp.path().to_owned(), temp.path().join("data")).unwrap();
    (temp, app)
}

#[test]
fn safe_config_and_tier_selection() {
    let config = json!({});
    let default = Settings::read(&config).unwrap();
    assert_eq!(default.for_height(128)[0].name, "240p");
    assert_eq!(default.for_height(720).len(), 3);
    assert_eq!(default.for_height(1080).len(), 4);
    let mut config = json!({"environment":{"optimization":{"video":{
        "segmentDuration":1,"resolutions":{"360p":{"height":360,"videoBitrate":"123K","audioBitrate":"64k","enabled":true}}
    }}}});
    let settings = Settings::read(&config).unwrap();
    let mut playlist = HEADER.to_owned();
    settings.tiers[0].add_to(&mut playlist, None);
    assert!(playlist.ends_with("BANDWIDTH=187000\n360p/playlist.m3u8\n\n"));
    let video = &mut config["environment"]["optimization"]["video"];
    video["segmentDuration"] = json!(11);
    assert!(Settings::read(&config).is_err());
    config["environment"]["optimization"]["video"]["segmentDuration"] = json!(4);
    config["environment"]["optimization"]["video"]["resolutions"]["360p"]["videoBitrate"] =
        json!("1k -f file");
    assert!(Settings::read(&config).is_err());
    config["environment"]["optimization"]["video"]["resolutions"] =
        json!({"../360p":{"height":360,"videoBitrate":"1k","audioBitrate":"2k","enabled":true}});
    assert!(Settings::read(&config).is_err());
}

#[test]
fn failed_publish_restores_every_replaced_file() {
    let data = tempfile::tempdir().unwrap();
    let stage = tempfile::tempdir_in(data.path()).unwrap();
    let targets = ["live", "small.jpg", "big.jpg"].map(|s| data.path().join(s));
    fs::create_dir(&targets[0]).unwrap();
    fs::write(targets[0].join("old"), "1").unwrap();
    fs::write(&targets[1], "2").unwrap();
    fs::write(&targets[2], "3").unwrap();
    fs::create_dir(stage.path().join("video")).unwrap();
    fs::write(stage.path().join("thumbnail.jpg"), "replacement").unwrap();
    // Missing modal.jpg fails the final move.
    assert!(publish(stage, &targets).is_err());
    assert!(targets[0].join("old").exists());
    assert_eq!(fs::read_to_string(&targets[1]).unwrap(), "2");
    assert_eq!(fs::read_to_string(&targets[2]).unwrap(), "3");
}

#[tokio::test]
async fn linked_outputs_and_ambiguous_posters_fail_before_encoding() {
    let (_temp, app) = setup();
    let album = app.data.join("photos/Album");
    fs::create_dir(&album).unwrap();
    fs::write(album.join("Shot.mp4"), "dummy").unwrap();
    fs::write(album.join("shot.JPG"), "dummy").unwrap();
    let result = process(&app, "Album", "Shot.mp4", |_, _, _| panic!("rendered")).await;
    assert_eq!(result.unwrap_err().status, axum::http::StatusCode::CONFLICT);
    fs::remove_file(album.join("shot.JPG")).unwrap();
    #[cfg(unix)]
    {
        let output = app.data.join("video/Album");
        fs::create_dir(&output).unwrap();
        std::os::unix::fs::symlink(&album, output.join("Shot.mp4")).unwrap();
        let result = process(&app, "Album", "Shot.mp4", |_, _, _| panic!("rendered")).await;
        assert_eq!(
            result.unwrap_err().status,
            axum::http::StatusCode::FORBIDDEN
        );
    }
    assert!(!album.join("original.mp4").exists());
}

#[tokio::test]
async fn regenerate_skips_existing_and_never_probes_a_playlist() {
    let (_temp, app) = setup();
    let dir = app.data.join("video/Album/Film.mp4");
    fs::create_dir_all(dir.join("360p")).unwrap();
    let master = dir.join("master.m3u8");
    fs::write(&master, "previous").unwrap();
    fs::write(dir.join("360p/playlist.m3u8"), "#EXTM3U\nnot-a-segment").unwrap();
    playlists(&app, false, |_| {}).await.unwrap();
    assert_eq!(fs::read_to_string(&master).unwrap(), "previous");
    playlists(&app, true, |_| {}).await.unwrap();
    let text = fs::read_to_string(&master).unwrap();
    assert!(text.ends_with("BANDWIDTH=928000\n360p/playlist.m3u8\n\n"));
    #[cfg(unix)]
    {
        fs::remove_file(&master).unwrap();
        let target = dir.join("protected");
        fs::write(&target, "unchanged").unwrap();
        std::os::unix::fs::symlink(&target, &master).unwrap();
        assert!(playlists(&app, true, |_| {}).await.is_err());
        assert_eq!(fs::read_to_string(&target).unwrap(), "unchanged");
    }
}

fn has_ffmpeg() -> bool {
    Command::new("ffmpeg")
        .args(["-hide_banner", "-encoders"])
        .output()
        .is_ok_and(|output| String::from_utf8_lossy(&output.stdout).contains("libx264"))
        && Command::new("ffprobe")
            .arg("-version")
            .output()
            .is_ok_and(|output| output.status.success())
}

fn clip(path: &Path) {
    let status = Command::new("ffmpeg")
        .args([
            "-nostdin",
            "-loglevel",
            "error",
            "-f",
            "lavfi",
            "-i",
            "testsrc2=s=120x160:r=12:d=0.5",
            "-c:v",
            "libx264",
            "-threads",
            "1",
        ])
        .arg(path)
        .status()
        .unwrap();
    assert!(status.success());
}

#[tokio::test]
async fn short_portrait_clip_upload_reprocess_and_playlist() {
    if !has_ffmpeg() {
        return;
    }
    let (_temp, app) = setup();
    let album = app.data.join("photos/Test Album");
    fs::create_dir(&album).unwrap();
    let filename = "100% Portrait.mp4";
    let path = album.join(filename);
    clip(&path);
    let info = probe(&path).await.unwrap();
    assert_eq!((info.width, info.height), (120, 160));
    assert!((info.duration - 0.5).abs() < 0.01);
    assert!(frame(&path, f64::NAN, 0).await.is_err());
    let stages = Mutex::new(Vec::new());
    process(&app, "Test Album", filename, |stage, percent, _| {
        if percent == 100 {
            stages.lock().unwrap().push(stage.to_owned());
        }
    })
    .await
    .unwrap();
    assert_eq!(
        stages.into_inner().unwrap(),
        ["rotation", "240p", "thumbnail", "modal-preview"]
    );
    let dir = app.data.join("video/Test Album").join(filename);
    let master = dir.join("master.m3u8");
    let text = fs::read_to_string(&master).unwrap();
    assert!(text.contains("RESOLUTION=180x240\n240p/playlist.m3u8"));
    let variant = fs::read_to_string(dir.join("240p/playlist.m3u8")).unwrap();
    assert!(variant.contains("#EXT-X-TARGETDURATION:1"));
    assert!(dir.join("240p/segment000.ts").metadata().unwrap().len() > 0);
    for (folder, width) in [("thumbnail", 512), ("modal", 2048)] {
        let file = app
            .data
            .join(format!("optimized/{folder}/Test Album/100% Portrait.jpg"));
        assert_eq!(image::image_dimensions(file).unwrap().0, width);
    }
    assert_eq!(
        fs::read(&path).unwrap(),
        fs::read(dir.join("original.mp4")).unwrap()
    );
    fs::remove_file(&master).unwrap();
    playlists(&app, false, |_| {}).await.unwrap();
    assert_eq!(fs::read_to_string(&master).unwrap(), text);
    app.db()
        .unwrap()
        .execute(
            "INSERT INTO image_metadata (album,filename,media_type)
         VALUES ('Test Album',?1,'video'), ('Test Album','missing.mp4','video')",
            [filename],
        )
        .unwrap();
    let output = Mutex::new(Vec::new());
    reprocess_all(&app, |line| output.lock().unwrap().push(line.to_owned()))
        .await
        .unwrap();
    assert!(output.into_inner().unwrap().ends_with(&[
        "Reprocessed: 1".into(),
        "Skipped: 1".into(),
        "Errors: 0".into()
    ]));
    assert_eq!(fs::read_to_string(&master).unwrap(), text);
    // Concurrent removal of a media record must not publish the stale result.
    fs::write(&master, "live").unwrap();
    let result = process(&app, "Test Album", filename, |stage, percent, _| {
        if stage == "modal-preview" && percent == 100 {
            app.db()
                .unwrap()
                .execute("DELETE FROM image_metadata WHERE filename=?1", [filename])
                .unwrap();
        }
    })
    .await;
    assert_eq!(result.unwrap_err().status, axum::http::StatusCode::CONFLICT);
    assert_eq!(fs::read_to_string(&master).unwrap(), "live");
}

#[tokio::test]
async fn interrupted_encode_discards_staging_without_touching_live_outputs() {
    if !has_ffmpeg() {
        return;
    }
    let (_temp, app) = setup();
    let album = app.data.join("photos/Album");
    let live = app.data.join("video/Album/Clip.mp4");
    fs::create_dir(&album).unwrap();
    fs::create_dir_all(&live).unwrap();
    fs::write(live.join("master.m3u8"), "live").unwrap();
    clip(&album.join("Clip.mp4"));
    let started = tokio::sync::Notify::new();
    tokio::select! {
        biased;
        _ = started.notified() => {},
        result = process(&app, "Album", "Clip.mp4", |stage, percent, _| {
            if stage == "thumbnail" && percent == 0 {
                started.notify_one();
            }
        }) => panic!("Expected cancellation, got {result:?}"),
    }
    assert_eq!(
        fs::read_to_string(live.join("master.m3u8")).unwrap(),
        "live"
    );
    assert!(!fs::read_dir(app.data.as_path()).unwrap().any(|file| {
        file.unwrap()
            .file_name()
            .to_string_lossy()
            .starts_with(".video-")
    }));
}

#[tokio::test]
async fn rotates_once_and_rejects_disguised_playlists() {
    if !has_ffmpeg() {
        return;
    }
    let temp = tempfile::tempdir().unwrap();
    let source = temp.path().join("source.mp4");
    let rotated = temp.path().join("rotated.mp4");
    let dest = temp.path().join("original.mp4");
    clip(&source);
    let output = Command::new("ffmpeg")
        .args(["-nostdin", "-v", "error", "-display_rotation", "90", "-i"])
        .arg(&source)
        .args(["-c", "copy"])
        .arg(&rotated)
        .output()
        .unwrap();
    if !output.status.success() {
        // FFmpeg 5 sets the matrix using a rotate tag during a stream copy.
        let status = Command::new("ffmpeg")
            .args(["-nostdin", "-v", "error", "-y", "-i"])
            .arg(&source)
            .args(["-c", "copy", "-metadata:s:v:0", "rotate=90"])
            .arg(&rotated)
            .status()
            .unwrap();
        assert!(status.success());
    }
    let info = probe(&rotated).await.unwrap();
    assert_eq!(info.rotation.abs(), 90);
    let result = ffmpeg::orient(&rotated, &dest, info, |_| {}).await.unwrap();
    assert_eq!(
        (result.width, result.height, result.rotation),
        (160, 120, 0)
    );
    assert_eq!(
        image::load_from_memory(&frame(&dest, 0.0, 0).await.unwrap())
            .unwrap()
            .width(),
        160
    );
    fs::write(
        &rotated,
        "#EXTM3U\n#EXT-X-TARGETDURATION:1\n#EXTINF:1,\nsource.mp4\n#EXT-X-ENDLIST\n",
    )
    .unwrap();
    assert!(probe(&rotated).await.is_err());
    assert!(frame(&rotated, 0.0, 100).await.is_err());
}
