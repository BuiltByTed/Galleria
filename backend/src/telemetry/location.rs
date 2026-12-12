//! GeoIP is an optional, local lookup. Login IP addresses never leave the
//! server for geocoding. A missing database must not prevent authentication.
use crate::App;
use chrono::Utc;
use flate2::read::GzDecoder;
use maxminddb::{Reader, geoip2};
use std::{
    io::{Read, Seek},
    net::IpAddr,
    path::{Path, PathBuf},
    sync::Mutex,
    time::{Duration, SystemTime},
};
use tokio::io::AsyncWriteExt;

const CITY_DB: &str = "GeoLite2-City.mmdb";
const MAX_ARCHIVE: u64 = 128 * 1024 * 1024;
const MAX_DATABASE: u64 = 512 * 1024 * 1024;

pub fn start(app: App) {
    if !app.configured() {
        return;
    }
    tokio::spawn(async move {
        if download(&app).await.is_err() {
            tracing::warn!("GeoIP database unavailable. Location lookup is disabled.");
        }
    });
}

async fn download(app: &App) -> anyhow::Result<()> {
    static DOWNLOADING: tokio::sync::Mutex<()> = tokio::sync::Mutex::const_new(());
    let _lock = DOWNLOADING.lock().await;
    let destination = app.data.join(CITY_DB);
    match tokio::fs::symlink_metadata(&destination).await {
        Ok(metadata) if metadata.is_file() && metadata.len() > 0 => return Ok(()),
        Ok(metadata) if metadata.is_file() => {}
        Ok(_) => anyhow::bail!("Unsafe GeoIP database path"),
        Err(err) if err.kind() == std::io::ErrorKind::NotFound => {}
        Err(err) => return Err(err.into()),
    }
    let month = Utc::now().format("%Y-%m");
    let url = format!("https://download.db-ip.com/free/dbip-city-lite-{month}.mmdb.gz");
    let mut source = app
        .client
        .get(url)
        .timeout(Duration::from_secs(120))
        .send()
        .await?;
    anyhow::ensure!(source.status().is_success(), "GeoIP download failed");
    let tmp = tempfile::tempfile_in(app.data.as_ref())?;
    let mut archive = tokio::fs::File::from_std(tmp);
    let mut size = 0;
    while let Some(chunk) = source.chunk().await? {
        size += chunk.len() as u64;
        anyhow::ensure!(size <= MAX_ARCHIVE, "GeoIP download is too large");
        archive.write_all(&chunk).await?;
    }
    archive.flush().await?;
    let file = archive.into_std().await;
    tokio::task::spawn_blocking(move || extract(file, &destination)).await?
}

fn extract(mut archive: std::fs::File, destination: &Path) -> anyhow::Result<()> {
    archive.rewind()?;
    let mut decoded = GzDecoder::new(archive).take(MAX_DATABASE + 1);
    let folder = destination
        .parent()
        .ok_or_else(|| anyhow::anyhow!("Invalid database path"))?;
    let mut temp = tempfile::NamedTempFile::new_in(folder)?;
    let size = std::io::copy(&mut decoded, &mut temp)?;
    anyhow::ensure!(size <= MAX_DATABASE, "GeoIP database is too large");
    // Validate before atomically replacing an empty or absent database.
    Reader::open_readfile(temp.path())?;
    temp.persist(destination)?;
    Ok(())
}

fn local_address(ip: IpAddr) -> bool {
    match ip.to_canonical() {
        IpAddr::V4(ip) => {
            ip.is_private() || ip.is_loopback() || ip.is_link_local() || ip.is_unspecified()
        }
        IpAddr::V6(ip) => {
            ip.is_loopback()
                || ip.is_unique_local()
                || ip.is_unicast_link_local()
                || ip.is_unspecified()
        }
    }
}

pub async fn geoip(app: &App, ip: &str) -> String {
    if ip == "unknown" {
        return "Local Network".into();
    }
    let Ok(ip) = ip.parse::<IpAddr>() else {
        return "Unknown".into();
    };
    if local_address(ip) {
        return "Local Network".into();
    }
    let path = app.data.join(CITY_DB);
    tokio::task::spawn_blocking(move || lookup(path, ip.to_canonical()))
        .await
        .ok()
        .flatten()
        .unwrap_or_else(|| "Unknown".into())
}

struct CachedCity {
    path: PathBuf,
    modified: SystemTime,
    size: u64,
    db: Reader<Vec<u8>>,
}

fn lookup(path: PathBuf, ip: IpAddr) -> Option<String> {
    static CACHE: Mutex<Option<CachedCity>> = Mutex::new(None);
    let metadata = std::fs::symlink_metadata(&path).ok()?;
    if !metadata.is_file() || metadata.len() > MAX_DATABASE {
        return None;
    }
    let modified = metadata.modified().ok()?;
    let size = metadata.len();
    let mut cached = CACHE.lock().ok()?;
    if cached
        .as_ref()
        .is_none_or(|old| old.path != path || old.modified != modified || old.size != size)
    {
        *cached = Some(CachedCity {
            db: Reader::open_readfile(&path).ok()?,
            path,
            modified,
            size,
        });
    }
    let location: geoip2::City<'_> = cached.as_ref()?.db.lookup(ip).ok()?;
    let country = location.country?;
    let name = country
        .names
        .as_ref()
        .and_then(|names| names.get("en").copied());
    match location.city {
        Some(city) => {
            let city = city
                .names
                .as_ref()
                .and_then(|names| names.get("en").copied());
            Some(format!(
                "{}, {}",
                city.unwrap_or("Unknown City"),
                name.unwrap_or("Unknown Country")
            ))
        }
        None => name.map(str::to_owned),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::Write;

    #[test]
    fn local_addresses_do_not_require_a_database() {
        for ip in [
            "127.0.0.1",
            "::1",
            "::ffff:192.168.1.2",
            "10.1.0.2",
            "172.31.1.5",
            "fd00::42",
        ] {
            assert!(local_address(ip.parse().unwrap()));
        }
        assert!(!local_address("172.32.1.5".parse().unwrap()));
    }

    #[test]
    fn corrupted_database_is_never_published() {
        let dir = tempfile::tempdir().unwrap();
        let mut bad = flate2::write::GzEncoder::new(
            tempfile::tempfile().unwrap(),
            flate2::Compression::fast(),
        );
        bad.write_all(b"bad database").unwrap();
        let path = dir.path().join(CITY_DB);
        assert!(extract(bad.finish().unwrap(), &path).is_err());
        assert!(!path.exists());
    }
}
