use super::*;
use serde_json::{Value, json};
use tempfile::tempdir;

fn count(db: &Connection, sql: &str) -> i64 {
    db.query_row(sql, [], |row| row.get(0)).unwrap()
}

#[test]
fn fresh_database_keeps_users_and_enforces_foreign_keys_after_restart() {
    let dir = tempdir().unwrap();
    let path = dir.path().join("gallery.db");
    let mut db = Connection::open(&path).unwrap();
    initialize(&mut db, dir.path()).unwrap();
    assert_eq!(count(&db, "SELECT count(*) FROM users"), 0);
    assert!(!dir.path().join("config.json").exists());
    db.execute_batch(
        "INSERT INTO users(email, role, password_hash) VALUES ('owner', 'admin', 'hash');
         INSERT INTO mfa_attempts(user_id, success) VALUES (1, 0);
         INSERT INTO mfa_attempts(user_id, success, created_at) VALUES (1, 0, datetime('now', '-2 days'));
         INSERT INTO push_subscriptions (user_id,endpoint,p256dh,auth) VALUES (1,'a','b','c');
         INSERT INTO sessions (sid,sess,expire) VALUES ('sid','{}',datetime('now','+1 day'));
         INSERT INTO albums (name) VALUES ('Private');"
    ).unwrap();
    drop(db);
    let mut db = Connection::open(path).unwrap();
    initialize(&mut db, dir.path()).unwrap();
    assert_eq!(
        count(
            &db,
            "SELECT count(*) FROM users WHERE email='owner' AND password_hash='hash'"
        ),
        1
    );
    assert_eq!(count(&db, "SELECT count(*) FROM sessions"), 1);
    assert_eq!(count(&db, "SELECT count(*) FROM mfa_attempts"), 1);
    assert_eq!(
        count(&db, "SELECT published + show_on_homepage FROM albums"),
        0
    );
    assert_eq!(count(&db, "SELECT downloads_enabled FROM albums"), 1);
    db.execute("DELETE FROM users", []).unwrap();
    assert_eq!(count(&db, "SELECT count(*) FROM mfa_attempts"), 0);
    assert_eq!(count(&db, "SELECT count(*) FROM push_subscriptions"), 0);
}

#[test]
fn legacy_upgrades_preserve_publication_choices_links_triggers_and_custom_columns() {
    let dir = tempdir().unwrap();
    let mut db = Connection::open_in_memory().unwrap();
    db.execute_batch(
        "CREATE TABLE albums (
             id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT UNIQUE NOT NULL,
             published BOOLEAN DEFAULT true, show_on_homepage BOOLEAN DEFAULT 1,
             downloads_enabled INTEGER DEFAULT 1, custom TEXT);
         CREATE TABLE image_metadata (
             id INTEGER PRIMARY KEY, album TEXT NOT NULL, filename TEXT NOT NULL);
         CREATE TABLE share_links (
             id INTEGER PRIMARY KEY, album TEXT REFERENCES albums(name) ON DELETE CASCADE,
             secret_key TEXT UNIQUE NOT NULL, expires_at DATETIME, notified INTEGER DEFAULT 0,
             video_id INTEGER REFERENCES image_metadata(id) ON DELETE CASCADE);
         CREATE INDEX by_album ON share_links(album);
         CREATE TRIGGER cleanup AFTER DELETE ON image_metadata BEGIN
             DELETE FROM share_links WHERE video_id = old.id;
         END;
         CREATE TABLE history (name TEXT);
         CREATE TRIGGER record_insert AFTER INSERT ON albums BEGIN
             INSERT INTO history(name) VALUES (new.name);
         END;
         INSERT INTO albums VALUES (1, 'Public', 1, 1, 0, 'kept');
         INSERT INTO albums (id, name) VALUES (123, 'Deleted');
         DELETE FROM albums WHERE id=123;
         INSERT INTO image_metadata VALUES (7, 'Public', 'movie.MP4'), (8,'Public','photo.png');
         INSERT INTO share_links VALUES (1,'Public','legacy',NULL,1,7);",
    )
    .unwrap();
    for _ in 0..2 {
        initialize(&mut db, dir.path()).unwrap();
    }
    assert_eq!(
        count(
            &db,
            "SELECT count(*) FROM image_metadata WHERE media_type='video' AND id=7"
        ),
        1
    );
    assert_eq!(
        count(
            &db,
            "SELECT count(*) FROM image_metadata WHERE media_type='photo' AND id=8"
        ),
        1
    );
    assert_eq!(
        count(
            &db,
            "SELECT count(*) FROM albums WHERE published=1 AND show_on_homepage=1 AND downloads_enabled=0 AND custom='kept'"
        ),
        1
    );
    db.execute_batch(
        "INSERT INTO album_view_counts(album, view_count) VALUES ('Public',25);
         UPDATE albums SET name='Renamed' WHERE name='Public';
         UPDATE image_metadata SET album='Renamed' WHERE album='Public';
         INSERT INTO albums (name) VALUES ('New');",
    )
    .unwrap();
    assert_eq!(count(&db, "SELECT id FROM albums WHERE name='New'"), 124);
    assert_eq!(
        count(
            &db,
            "SELECT published + show_on_homepage FROM albums WHERE name='New'"
        ),
        0
    );
    assert_eq!(
        count(&db, "SELECT count(*) FROM history WHERE name='New'"),
        1
    );
    assert_eq!(
        count(
            &db,
            "SELECT view_count FROM album_view_counts WHERE album='Renamed'"
        ),
        25
    );
    assert_eq!(
        count(
            &db,
            "SELECT count(*) FROM share_links WHERE album='Renamed' AND video_id=7 AND notified=1"
        ),
        1
    );
    assert_eq!(
        count(
            &db,
            "SELECT count(*) FROM sqlite_schema WHERE name IN ('by_album','cleanup')"
        ),
        2
    );
    db.execute("UPDATE image_metadata SET album='New' WHERE id=7", [])
        .unwrap();
    assert_eq!(count(&db, "SELECT count(*) FROM share_links"), 0);
    assert_eq!(
        count(&db, "SELECT count(*) FROM pragma_foreign_key_check"),
        0
    );
}

#[test]
fn earlier_links_import_as_album_only_and_old_expirations_are_not_announced() {
    let dir = tempdir().unwrap();
    let mut db = Connection::open_in_memory().unwrap();
    db.execute_batch(
        "CREATE TABLE albums (id INTEGER PRIMARY KEY, name TEXT UNIQUE, published INTEGER DEFAULT 0);
         CREATE TABLE share_links (
             id INTEGER PRIMARY KEY, album TEXT NOT NULL, secret_key TEXT UNIQUE, expires_at DATETIME);
         INSERT INTO albums (name) VALUES ('Album');
         INSERT INTO share_links (album, secret_key, expires_at) VALUES
             ('Album', 'old', datetime('now', '-1 day')), ('Album','unlimited', NULL);"
    ).unwrap();
    initialize(&mut db, dir.path()).unwrap();
    assert_eq!(
        count(
            &db,
            "SELECT count(*) FROM share_links WHERE video_id IS NULL"
        ),
        2
    );
    assert_eq!(
        count(
            &db,
            "SELECT notified FROM share_links WHERE secret_key='old'"
        ),
        1
    );
    assert_eq!(
        count(
            &db,
            "SELECT notified FROM share_links WHERE secret_key='unlimited'"
        ),
        0
    );
    assert_eq!(count(&db, "SELECT downloads_enabled FROM albums"), 1);
    db.execute("DELETE FROM albums", []).unwrap();
    assert_eq!(count(&db, "SELECT count(*) FROM share_links"), 0);
}

#[test]
fn migration_failure_rolls_back_schema_and_restores_connection_settings() {
    let dir = tempdir().unwrap();
    let mut db = Connection::open_in_memory().unwrap();
    db.execute_batch(
        "CREATE TABLE albums (id INTEGER PRIMARY KEY, name TEXT UNIQUE, published INTEGER DEFAULT 1);
         CREATE TABLE share_links (id INTEGER PRIMARY KEY, album TEXT, secret_key TEXT UNIQUE, expires_at DATETIME);
         INSERT INTO share_links (album, secret_key) VALUES ('orphan', 'token');"
    ).unwrap();
    assert!(initialize(&mut db, dir.path()).is_err());
    assert_eq!(count(&db, "PRAGMA foreign_keys"), 1);
    assert_eq!(count(&db, "PRAGMA legacy_alter_table"), 0);
    assert_eq!(count(&db, "SELECT count(*) FROM share_links"), 1);
    assert_eq!(
        count(
            &db,
            "SELECT count(*) FROM pragma_table_info('share_links') WHERE name='video_id'"
        ),
        0
    );
    db.execute("INSERT INTO albums (name) VALUES ('orphan')", [])
        .unwrap();
    initialize(&mut db, dir.path()).unwrap();
    assert_eq!(count(&db, "SELECT published FROM albums"), 1);
}

#[test]
fn milestone_import_never_decreases_counts_or_resurrects_unknown_albums() {
    let dir = tempdir().unwrap();
    let mut db = Connection::open_in_memory().unwrap();
    initialize(&mut db, dir.path()).unwrap();
    db.execute_batch(
        "INSERT INTO albums (name) VALUES ('One'), ('Two'), ('Three');
         INSERT INTO album_view_counts (album, view_count, last_milestone) VALUES ('One', 1234, 1000);"
    ).unwrap();
    fs::write(
        dir.path().join(".album-milestones.json"),
        r#"{"One":100,"Two":5000,"Three":-1,"Unknown":7}"#,
    )
    .unwrap();
    for _ in 0..2 {
        initialize(&mut db, dir.path()).unwrap();
    }
    assert_eq!(count(&db, "SELECT count(*) FROM album_view_counts"), 2);
    assert_eq!(
        count(
            &db,
            "SELECT last_milestone FROM album_view_counts WHERE album='One'"
        ),
        1000
    );
    assert_eq!(
        count(
            &db,
            "SELECT view_count FROM album_view_counts WHERE album='One'"
        ),
        1234
    );
    assert_eq!(
        count(
            &db,
            "SELECT last_milestone FROM album_view_counts WHERE album='Two'"
        ),
        5000
    );
}

#[test]
fn legacy_avatar_and_blur_upgrade_once_and_color_reset_requires_explicit_call() {
    let dir = tempdir().unwrap();
    let mut db = Connection::open_in_memory().unwrap();
    let config = dir.path().join("config.json");
    let photos = dir.path().join("photos");
    fs::create_dir(&photos).unwrap();
    image::RgbaImage::new(128, 192)
        .save(photos.join("avatar.png"))
        .unwrap();
    let original = json!({
        "branding": { "primaryColor":"#116611","secondaryColor":"#552244","headerBlur":true },
        "other": { "preserve": true }
    });
    fs::write(&config, original.to_string()).unwrap();
    initialize(&mut db, dir.path()).unwrap();
    let upgraded = fs::read(&config).unwrap();
    let settings: Value = serde_json::from_slice(&upgraded).unwrap();
    assert_eq!(settings["branding"]["headerBlur"], 10);
    assert_eq!(settings["branding"]["primaryColor"], "#116611");
    assert_eq!(settings["branding"]["secondaryColor"], "#552244");
    assert_eq!(
        settings["branding"]["headerAvatarPath"],
        "/photos/avatar-header.webp"
    );
    assert!(settings["branding"]["avatarCacheBust"].is_number());
    assert_eq!(
        image::image_dimensions(photos.join("avatar-header.webp")).unwrap(),
        (80, 80)
    );
    initialize(&mut db, dir.path()).unwrap();
    assert_eq!(fs::read(&config).unwrap(), upgraded);
    reset_colors(dir.path()).unwrap();
    let reset: Value = serde_json::from_slice(&fs::read(&config).unwrap()).unwrap();
    assert_eq!(reset["branding"]["primaryColor"], "#4ade80");
    assert_eq!(reset["branding"]["secondaryColor"], "#22c55e");
    assert_eq!(reset["other"], original["other"]);
}

#[test]
fn repeated_startup_keeps_account_credentials_and_preserves_existing_auth_methods() {
    let dir = tempdir().unwrap();
    let mut db = Connection::open_in_memory().unwrap();
    db.execute_batch(
        &include_str!("tables.sql").replace("is_active INTEGER NOT NULL DEFAULT 1,", ""),
    )
    .unwrap();
    db.execute_batch(
        r#"INSERT INTO users(id,email,password_hash,role,auth_methods,mfa_enabled,passkeys)
           VALUES (23, 'admin', 'hash', 'admin', '["credentials","passkey"]',
               1, '[{"id":"key","counter":48}]');"#,
    )
    .unwrap();
    initialize(&mut db, dir.path()).unwrap();
    assert_eq!(
        count(
            &db,
            "SELECT count(*) FROM users WHERE is_active=1 AND mfa_enabled=1 AND id=23
        AND json_extract(passkeys,'$[0].counter')=48 AND json_array_length(auth_methods)=2"
        ),
        1
    );
    db.execute("UPDATE users SET is_active=0", []).unwrap();
    initialize(&mut db, dir.path()).unwrap();
    assert_eq!(count(&db, "SELECT is_active FROM users"), 0);
}

#[cfg(unix)]
#[test]
fn config_symlinks_are_not_followed_or_replaced() {
    let dir = tempdir().unwrap();
    let mut db = Connection::open_in_memory().unwrap();
    let other = dir.path().join("other.json");
    let config = dir.path().join("config.json");
    let text = r#"{"branding":{"headerBlur":false}}"#;
    fs::write(&other, text).unwrap();
    std::os::unix::fs::symlink(&other, &config).unwrap();
    assert!(initialize(&mut db, dir.path()).is_err());
    assert!(reset_colors(dir.path()).is_err());
    assert!(config.is_symlink());
    assert_eq!(fs::read_to_string(other).unwrap(), text);
}

#[test]
fn legacy_mfa_attempts_remain_counted_and_successful_totp_steps_are_single_use() {
    let dir = tempdir().unwrap();
    let mut db = Connection::open_in_memory().unwrap();
    db.execute_batch(
        "CREATE TABLE mfa_attempts (
             id INTEGER PRIMARY KEY AUTOINCREMENT, user_id INTEGER NOT NULL,
             ip_address TEXT, success INTEGER NOT NULL, created_at TEXT DEFAULT CURRENT_TIMESTAMP
         );
         INSERT INTO mfa_attempts (user_id,success) VALUES (1,0);",
    )
    .unwrap();
    initialize(&mut db, dir.path()).unwrap();
    assert_eq!(
        count(&db, "SELECT count(*) FROM mfa_attempts WHERE success=0"),
        1
    );
    let insert = "INSERT INTO mfa_attempts(user_id,success,totp_step) VALUES (?1,?2,?3)";
    db.execute(insert, (1, 0, 42)).unwrap();
    db.execute(insert, (1, 1, 42)).unwrap();
    db.execute(insert, (2, 1, 42)).unwrap();
    assert!(db.execute(insert, (1, 1, 42)).is_err());
    db.execute(insert, (1, 1, 43)).unwrap();
}
