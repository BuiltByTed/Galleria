//! Database snapshots must work before App::new can migrate the source.
use crate::{ApiError, ApiResult, safe_path};
use rusqlite::{Connection, OpenFlags};
use std::fs::{self, File};
use std::io::Write;
use std::path::{Path, PathBuf};

pub fn backup(data: &Path) -> ApiResult<PathBuf> {
    // Match App::new when the configured storage root itself is a symlink.
    // Components beneath that root must always be real files or directories.
    let data = data.canonicalize()?;
    snapshot(&data, &safe_path(&data, &["backups"])?)
}

pub fn backup_for_command(data: &Path, args: &[String]) -> ApiResult<PathBuf> {
    match args {
        [] => backup(data),
        [dir] if !dir.starts_with('-') && !dir.is_empty() => {
            snapshot(&data.canonicalize()?, Path::new(dir))
        }
        _ => Err(ApiError::bad("Usage: backup-database [output-directory]")),
    }
}

fn private_file(path: &Path) -> ApiResult<File> {
    let mut options = File::options();
    options.create_new(true).write(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options.mode(0o600);
    }
    Ok(options.open(path)?)
}

fn snapshot(data: &Path, parent: &Path) -> ApiResult<PathBuf> {
    let db_path = safe_path(data, &["gallery.db"])?;
    for file in ["gallery.db-wal", "gallery.db-shm", "gallery.db-journal"] {
        safe_path(data, &[file])?;
    }
    let config = safe_path(data, &["config.json"])?;
    if !db_path.is_file() || (config.try_exists()? && !config.is_file()) {
        return Err(ApiError::bad("Missing database or invalid config path"));
    }
    let source = Connection::open_with_flags(
        db_path,
        OpenFlags::SQLITE_OPEN_READ_ONLY | OpenFlags::SQLITE_OPEN_NOFOLLOW,
    )?;

    let mut builder = fs::DirBuilder::new();
    builder.recursive(true);
    let mut staging = tempfile::Builder::new();
    staging.prefix(".pending-");
    #[cfg(unix)]
    {
        use std::os::unix::fs::{DirBuilderExt, PermissionsExt};
        builder.mode(0o700);
        staging.permissions(fs::Permissions::from_mode(0o700));
    }
    builder.create(parent)?;
    if !fs::symlink_metadata(parent)?.is_dir() {
        return Err(ApiError::bad("Invalid backup directory"));
    }
    let staged = staging.tempdir_in(parent)?;
    let path = staged.path().join("gallery.db");
    drop(private_file(&path)?);
    // The SQLite online backup API includes committed data still in the WAL.
    // Holding a read snapshot prevents restarts from starving a busy gallery.
    source.execute_batch("BEGIN; SELECT count(*) FROM sqlite_schema;")?;
    source.backup(rusqlite::MAIN_DB, &path, None)?;
    source.execute_batch("COMMIT")?;
    {
        let db = Connection::open_with_flags(&path, OpenFlags::SQLITE_OPEN_READ_WRITE)?;
        // The restore must require only gallery.db, even for a WAL source.
        db.pragma_update(None, "journal_mode", "DELETE")?;
        let result: String = db.query_row("PRAGMA integrity_check", [], |r| r.get(0))?;
        if result != "ok" {
            return Err(ApiError::internal("Backup failed SQLite integrity check"));
        }
    }
    File::open(&path)?.sync_all()?;
    if config.try_exists()? {
        let mut copy = private_file(&staged.path().join("config.json"))?;
        copy.write_all(&fs::read(config)?)?;
        copy.sync_all()?;
    }

    #[cfg(unix)]
    File::open(staged.path())?.sync_all()?;
    let date = chrono::Utc::now().format("%Y-%m-%dT%H-%M-%SZ");
    let output = parent.join(format!("gallery-backup-{date}-{}", crate::random_hex(12)));
    // Publish only complete snapshots. Never remove existing recovery points.
    fs::rename(staged.path(), &output)?;
    let _ = staged.keep();
    #[cfg(unix)]
    File::open(parent)?.sync_all()?;
    Ok(output)
}
