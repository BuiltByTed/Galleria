use super::*;
use tempfile::{TempDir, tempdir};

#[test]
fn snapshots_include_committed_wal_data_and_exact_config_before_migrations() {
    let dir = tempdir().unwrap();
    let data = dir.path();
    let db = Connection::open(data.join("gallery.db")).unwrap();
    db.execute_batch(
        "PRAGMA journal_mode=WAL; PRAGMA wal_autocheckpoint=0;
        CREATE TABLE legacy(name TEXT); INSERT INTO legacy VALUES ('saved');
        BEGIN; INSERT INTO legacy VALUES ('pending')",
    )
    .unwrap();
    let bytes = b"{ \"mode\": \"legacy\" }\n";
    fs::write(data.join("config.json"), bytes).unwrap();
    let first = backup(data).unwrap();
    db.execute_batch("COMMIT").unwrap();
    let second = backup_for_command(data, &[]).unwrap();
    assert_ne!(first, second);
    for (dir, n) in [(first, 1), (second, 2)] {
        assert_eq!(dir.parent(), Some(data.join("backups").as_path()));
        assert_eq!(fs::read(dir.join("config.json")).unwrap(), bytes);
        let snapshot = dir.join("gallery.db");
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            assert_eq!(dir.metadata().unwrap().permissions().mode() & 0o777, 0o700);
            for name in ["config.json", "gallery.db"] {
                assert_eq!(
                    dir.join(name).metadata().unwrap().permissions().mode() & 0o777,
                    0o600
                );
            }
        }
        let copy = Connection::open(snapshot).unwrap();
        assert_eq!(
            n,
            copy.query_row("SELECT count(*) FROM legacy", [], |row| row
                .get::<_, i64>(0))
                .unwrap()
        );
    }
}

#[test]
fn snapshot_never_creates_source_or_publishes_damaged_database() {
    let dir = tempdir().unwrap();
    let path = dir.path().join("gallery.db");
    assert!(backup(dir.path()).is_err());
    assert!(!path.exists());
    fs::write(&path, b"invalid sqlite data").unwrap();
    assert!(backup(dir.path()).is_err());
    assert_eq!(fs::read(path).unwrap(), b"invalid sqlite data");
    if let Ok(mut contents) = fs::read_dir(dir.path().join("backups")) {
        assert!(contents.next().is_none());
    }
}

#[cfg(unix)]
#[test]
fn snapshot_refuses_symlinked_targets() {
    let dir = tempdir().unwrap();
    let outside = tempdir().unwrap();
    let db = Connection::open(dir.path().join("gallery.db")).unwrap();
    db.execute_batch("CREATE TABLE legacy(id INTEGER)").unwrap();
    std::os::unix::fs::symlink(outside.path(), dir.path().join("backups")).unwrap();
    assert!(backup(dir.path()).is_err());
    assert_eq!(fs::read_dir(outside.path()).unwrap().count(), 0);
}

fn fixture() -> (TempDir, App, Connection) {
    let dir = tempdir().unwrap();
    let app = App::new(dir.path().into(), dir.path().into()).unwrap();
    let db = app.db().unwrap();
    db.execute("INSERT INTO albums(name,published) VALUES ('Test',1)", [])
        .unwrap();
    fs::create_dir_all(app.data.join("photos/Test")).unwrap();
    (dir, app, db)
}

#[tokio::test]
async fn rename_moves_video_files_and_posters_and_refreshes_json_only_on_apply() {
    let (_dir, app, db) = fixture();
    db.execute("INSERT INTO image_metadata(album,filename,media_type) VALUES ('Test','Test-Clip.mp4','video')",[]).unwrap();
    let files = [
        "photos/Test/Test-Clip.mp4",
        "optimized/thumbnail/Test/Test-Clip.jpg",
        "video/Test/Test-Clip.mp4/master.m3u8",
    ];
    for name in files {
        let path = app.data.join(name);
        fs::create_dir_all(path.parent().unwrap()).unwrap();
        fs::write(path, name).unwrap();
    }
    let command = "normalize-all-filenames";
    run(&app, command, &[]).await.unwrap();
    assert!(app.data.join(files[0]).is_file());
    run(&app, command, &["--apply".into()]).await.unwrap();
    for name in files {
        assert!(!app.data.join(name).exists());
        assert_eq!(
            fs::read_to_string(app.data.join(name.replace('-', " "))).unwrap(),
            name
        );
    }
    compare_album(&app, &db, "Test").unwrap();
    db.execute("UPDATE image_metadata SET title='New label'", [])
        .unwrap();
    assert!(compare_album(&app, &db, "Test").is_err());
}

#[tokio::test]
async fn collisions_roll_back_and_duplicate_cleanup_preserves_real_files_and_metadata() {
    let (_dir, app, db) = fixture();
    let album = app.data.join("photos/Test");
    for name in ["One-Two.jpg", "A-B.jpg", "A B.jpg"] {
        fs::write(album.join(name), name).unwrap();
        db.execute(
            "INSERT INTO image_metadata(album,filename) VALUES ('Test',?)",
            [name],
        )
        .unwrap();
    }
    let apply = ["--apply".to_string()];
    assert!(run(&app, "normalize-all-filenames", &[]).await.is_err());
    assert!(run(&app, "normalize-all-filenames", &apply).await.is_err());
    assert!(album.join("One-Two.jpg").exists());
    assert!(!album.join("One Two.jpg").exists());
    db.execute_batch(
        "INSERT INTO image_metadata(album,filename,title) VALUES
        ('Test','one two.jpg',NULL), ('Test','one_two.jpg','Keep me')",
    )
    .unwrap();
    let count = || {
        db.query_row("SELECT count(*) FROM image_metadata", [], |r| {
            r.get::<_, i64>(0)
        })
        .unwrap()
    };
    run(&app, "fix-duplicate-images", &[]).await.unwrap();
    assert_eq!(count(), 5);
    run(&app, "fix-duplicate-images", &apply).await.unwrap();
    assert_eq!(count(), 4);
    assert_eq!(
        db.query_row(
            "SELECT filename FROM image_metadata WHERE title='Keep me'",
            [],
            |r| r.get::<_, String>(0)
        )
        .unwrap(),
        "one_two.jpg"
    );
}

#[tokio::test]
async fn reset_requires_confirmation_and_restores_files_after_database_failure() {
    let (_dir, app, db) = fixture();
    let path = app.data.join("photos/Test");
    let other = app.data.join("photos/Other");
    fs::create_dir(&other).unwrap();
    fs::write(path.join("photo.jpg"), b"image").unwrap();
    let command = "delete-all-albums";
    let confirmation = ["--confirm-delete-all-albums".into()];
    assert!(run(&app, command, &[]).await.is_err());
    db.execute_batch("CREATE TRIGGER fail_delete BEFORE DELETE ON albums BEGIN SELECT RAISE(ABORT,'blocked'); END").unwrap();
    assert!(run(&app, command, &confirmation).await.is_err());
    assert_eq!(fs::read(path.join("photo.jpg")).unwrap(), b"image");
    db.execute_batch("DROP TRIGGER fail_delete").unwrap();
    run(&app, command, &confirmation).await.unwrap();
    assert!(!path.exists());
    assert!(other.exists());
}

#[tokio::test]
async fn sync_case_and_collapse_spaces_preserve_originals() {
    let (_dir, app, db) = fixture();
    db.execute(
        "INSERT INTO image_metadata(album,filename) VALUES ('Test','Photo  Name.jpg')",
        [],
    )
    .unwrap();
    let album = app.data.join("photos/Test");
    fs::write(album.join("photo  name.JPG"), b"image").unwrap();
    let apply = ["--apply".into()];
    run(&app, "sync-db-to-disk", &apply).await.unwrap();
    run(&app, "collapse-spaces-in-db", &apply).await.unwrap();
    assert_eq!(fs::read(album.join("photo name.JPG")).unwrap(), b"image");
    assert_eq!(
        db.query_row("SELECT filename FROM image_metadata", [], |r| r
            .get::<_, String>(0))
            .unwrap(),
        "photo name.JPG"
    );
}

#[tokio::test]
async fn a_pending_video_rename_cannot_replace_an_unregistered_photo_poster() {
    let (_dir, app, db) = fixture();
    let album = app.data.join("photos/Test");
    db.execute(
        "INSERT INTO image_metadata(album,filename,media_type) VALUES('Test','A-B.mp4','video')",
        [],
    )
    .unwrap();
    fs::write(album.join("A-B.mp4"), b"movie").unwrap();
    fs::write(album.join("A B.jpg"), b"original photograph").unwrap();
    assert!(
        run(&app, "normalize-all-filenames", &["--apply".into()])
            .await
            .is_err()
    );
    assert!(album.join("A-B.mp4").is_file());
    assert_eq!(
        fs::read(album.join("A B.jpg")).unwrap(),
        b"original photograph"
    );
}

#[test]
fn custom_directory_creates_private_snapshot_without_pruning_existing_backups() {
    let data = tempdir().unwrap();
    let output = tempdir().unwrap();
    let db = Connection::open(data.path().join("gallery.db")).unwrap();
    db.execute_batch("CREATE TABLE legacy(id INTEGER)").unwrap();
    for n in 1..=31 {
        fs::write(
            output
                .path()
                .join(format!("gallery-backup-2022-01-{n:02}T00-00-00.db")),
            b"keep",
        )
        .unwrap();
    }
    let snapshot =
        backup_for_command(data.path(), &[output.path().to_string_lossy().into_owned()]).unwrap();
    assert_eq!(snapshot.parent(), Some(output.path()));
    assert!(snapshot.join("gallery.db").is_file());
    assert!(!snapshot.join("config.json").exists());
    assert_eq!(fs::read_dir(output.path()).unwrap().count(), 32);
}
