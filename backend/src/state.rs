use rusqlite::{Connection, OpenFlags};
use serde_json::{Value, json};
use std::{
    env, fs,
    io::Write,
    path::{Path, PathBuf},
    sync::{Arc, RwLock},
    time::Duration,
};
use tokio::sync::Mutex;
use tokio_util::sync::CancellationToken;

use crate::{ApiError, ApiResult, random_hex, safe_path};

#[derive(Clone)]
pub struct App {
    pub root: Arc<PathBuf>,
    pub data: Arc<PathBuf>,
    pub client: reqwest::Client,
    pub jobs: Arc<crate::jobs::Jobs>,
    pub security: Arc<crate::security::Security>,
    pub media_lock: Arc<Mutex<()>>,
    pub config_lock: Arc<Mutex<()>>,
    pub shutdown: CancellationToken,
    config: Arc<RwLock<Config>>,
}
struct Config {
    raw: Value,
    live: Value,
    configured: bool,
    site: String,
    api: String,
}

pub(crate) fn env_value(key: &str) -> Option<String> {
    env::var(key).ok().filter(|s| is_set(s))
}
pub(crate) fn is_set(s: &str) -> bool {
    !matches!(
        s.trim().to_ascii_lowercase().as_str(),
        "" | "-" | "notset" | "none" | "null"
    )
}
pub fn normalize_origin(value: &str) -> Option<String> {
    let raw = value.trim();
    if !is_set(raw)
        || raw.chars().any(|c| {
            c.is_whitespace() || c.is_control() || matches!(c, '@' | '?' | '#' | '\\' | ',')
        })
    {
        return None;
    }
    let authority = raw.split_once("://").map_or(raw, |(_, r)| r);
    if authority.trim_end_matches('/').contains('/')
        || authority.ends_with("//")
        || authority.trim_end_matches('/').ends_with(':')
    {
        return None;
    }
    let full = if raw.contains("://") {
        raw.to_string()
    } else {
        format!("https://{raw}")
    };
    let url = url::Url::parse(&full).ok()?;
    if !matches!(url.scheme(), "http" | "https")
        || !url
            .host_str()?
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || matches!(c, '.' | '-' | '_' | '[' | ']' | ':'))
        || url.path() != "/"
    {
        return None;
    }
    Some(url.origin().ascii_serialization())
}
fn domain(key: &str) -> ApiResult<Option<String>> {
    env_value(key)
        .map(|val| {
            normalize_origin(&val)
                .ok_or_else(|| ApiError::internal(format!("Invalid origin in {key}")))
        })
        .transpose()
}
impl Config {
    fn load(data: &Path) -> ApiResult<Self> {
        let path = safe_path(data, &["config.json"])?;
        match fs::read(path) {
            Ok(bytes) => Self::parse(serde_json::from_slice(&bytes)?, true),
            Err(err) if err.kind() == std::io::ErrorKind::NotFound => {
                let mut defaults: Value =
                    serde_json::from_str(include_str!("../../config/config.defaults.json"))?;
                defaults["environment"]["auth"]["sessionSecret"] = json!(random_hex(32));
                defaults["environment"]["backend"]["allowedOrigins"] = json!([]);
                defaults["branding"]["siteName"] = json!("Galleria");
                defaults["branding"]["metaDescription"] = json!("Galleria");
                Self::parse(defaults, false)
            }
            Err(err) => Err(err.into()),
        }
    }
    fn parse(raw: Value, configured: bool) -> ApiResult<Self> {
        if ["frontend", "backend", "security", "auth"]
            .iter()
            .any(|&k| !raw["environment"][k].is_object())
        {
            return Err(ApiError::internal("Incomplete environment configuration"));
        }
        let mut live = raw.clone();
        for (name, section, key) in [
            (
                "GOOGLE_CLIENT_SECRET",
                "/environment/auth/google",
                "clientSecret",
            ),
            ("SESSION_SECRET", "/environment/auth", "sessionSecret"),
            ("ANALYTICS_USERNAME", "/analytics/openobserve", "username"),
            ("ANALYTICS_PASSWORD", "/analytics/openobserve", "password"),
            (
                "ANALYTICS_SERVICE_TOKEN",
                "/analytics/openobserve",
                "serviceToken",
            ),
        ] {
            if let (Some(val), Some(obj)) = (
                env_value(name),
                live.pointer_mut(section).and_then(Value::as_object_mut),
            ) {
                obj.insert(key.to_string(), Value::String(val));
            }
        }
        let environment = &live["environment"];
        let auth = &environment["auth"];
        let secret = auth["sessionSecret"].as_str().unwrap_or("").trim();
        if !is_set(secret)
            || matches!(
                secret,
                "your-session-secret-here"
                    | "CHANGE_ME_IN_PRODUCTION_OR_SETUP_WILL_GENERATE_ONE"
                    | "********"
            )
        {
            return Err(ApiError::internal(
                "Set a unique session secret before starting Galleria",
            ));
        }
        let common = domain("DOMAIN")?;
        let frontend = &environment["frontend"];
        let api = domain("API_URL")?
            .or(domain("BACKEND_DOMAIN")?)
            .or_else(|| {
                if common.is_none() {
                    frontend["apiUrl"].as_str().and_then(normalize_origin)
                } else {
                    None
                }
            })
            .unwrap_or_default();
        let site = domain("FRONTEND_DOMAIN")?
            .or(common)
            .or_else(|| frontend["siteUrl"].as_str().and_then(normalize_origin))
            .or_else(|| {
                environment["backend"]["allowedOrigins"][0]
                    .as_str()
                    .and_then(normalize_origin)
            })
            .unwrap_or_else(|| api.clone());
        if auth["google"]["enabled"] == true
            && (site.starts_with("https://") || api.starts_with("https://"))
            && auth["google"]["clientSecret"]
                .as_str()
                .is_none_or(str::is_empty)
        {
            return Err(ApiError::internal(
                "Google sign-in is enabled but its secret is missing",
            ));
        }
        Ok(Self {
            raw,
            live,
            site,
            api,
            configured,
        })
    }
}

fn connect(data: &Path, create: bool) -> ApiResult<Connection> {
    let path = safe_path(data, &["gallery.db"])?;
    let mut flags = OpenFlags::SQLITE_OPEN_READ_WRITE | OpenFlags::SQLITE_OPEN_NO_MUTEX;
    if create {
        flags |= OpenFlags::SQLITE_OPEN_CREATE;
    }
    let db = Connection::open_with_flags(path, flags)?;
    db.busy_timeout(Duration::from_secs(5))?;
    db.pragma_update(None, "foreign_keys", true)?;
    Ok(db)
}
impl App {
    pub fn new(root: PathBuf, data: PathBuf) -> ApiResult<Self> {
        fs::create_dir_all(&data)?;
        let data = fs::canonicalize(data)?;
        for name in ["photos", "optimized", "video", "logs"] {
            fs::create_dir_all(safe_path(&data, &[name])?)?;
        }
        let mut db = connect(&data, true)?;
        crate::schema::initialize(&mut db, &data)?;
        let config = Config::load(&data)?;
        Ok(Self {
            root: Arc::new(root),
            data: Arc::new(data),
            config: Arc::new(RwLock::new(config)),
            client: reqwest::Client::builder()
                .redirect(reqwest::redirect::Policy::none())
                .connect_timeout(Duration::from_secs(10))
                .timeout(Duration::from_secs(60))
                .user_agent(concat!("Galleria/", env!("CARGO_PKG_VERSION")))
                .build()?,
            jobs: Default::default(),
            security: Arc::new(crate::security::Security::new()?),
            config_lock: Default::default(),
            media_lock: Default::default(),
            shutdown: CancellationToken::new(),
        })
    }
    pub fn db(&self) -> ApiResult<Connection> {
        connect(&self.data, false)
    }
    pub fn log_level(&self) -> tracing::Level {
        self.config.read().unwrap().live["environment"]["logging"]["level"]
            .as_str()
            .and_then(|s| match s {
                "all" => Some(tracing::Level::TRACE),
                "verbose" => Some(tracing::Level::DEBUG),
                other => other.parse().ok(),
            })
            .unwrap_or(tracing::Level::ERROR)
    }
    pub fn config(&self) -> Value {
        self.config.read().unwrap().live.clone()
    }
    pub fn raw_config(&self) -> Value {
        self.config.read().unwrap().raw.clone()
    }
    pub fn configured(&self) -> bool {
        self.config.read().unwrap().configured
    }
    pub fn site_url(&self) -> String {
        self.config.read().unwrap().site.clone()
    }
    pub fn api_url(&self) -> String {
        self.config.read().unwrap().api.clone()
    }
    /// Callers hold config_lock across read/modify/write. Never serialize environment overrides.
    pub fn save_config(&self, next: &Value) -> ApiResult<()> {
        let path = safe_path(&self.data, &["config.json"])?;
        let (temp, publish) = self.stage_config(next)?;
        temp.persist(path).map_err(|e| e.error)?;
        publish();
        Ok(())
    }
    /// Setup must wait for the first admin's transaction before activating the
    /// configuration. Call the returned function only once persistence succeeds.
    pub(crate) fn stage_config(
        &self,
        next: &Value,
    ) -> ApiResult<(tempfile::NamedTempFile, impl FnOnce() + '_)> {
        let snapshot = Config::parse(next.clone(), true)?;
        let mut temp = tempfile::NamedTempFile::new_in(self.data.as_ref())?;
        serde_json::to_writer_pretty(&mut temp, next)?;
        writeln!(&mut temp)?;
        temp.as_file().sync_all()?;
        Ok((temp, move || self.publish(snapshot)))
    }
    fn publish(&self, snapshot: Config) {
        *self.config.write().unwrap() = snapshot;
    }
    /// Keep a working configuration through missing, invalid or partially copied updates.
    pub async fn watch_config(self) {
        let path = self.data.join("config.json");
        let stamp = || fs::metadata(&path).and_then(|m| m.modified()).ok();
        let mut last = stamp();
        loop {
            tokio::time::sleep(Duration::from_secs(2)).await;
            if last == stamp() {
                continue;
            }
            let _lock = self.config_lock.lock().await;
            last = stamp();
            match Config::load(&self.data) {
                Ok(snapshot) if snapshot.configured => self.publish(snapshot),
                _ => tracing::warn!("Keeping previous configuration after invalid update"),
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn origins_allow_authorities_only() {
        assert_eq!(
            normalize_origin("EXAMPLE.org:443/").as_deref(),
            Some("https://example.org")
        );
        assert_eq!(
            normalize_origin("http://[::1]:3000").as_deref(),
            Some("http://[::1]:3000")
        );
        for bad in [
            "null",
            "ftp://example.org",
            "bad user@site.com",
            "example.org/path",
            "https://example.org/..",
            "example.org?",
            "https://example.org#",
            "https://a@b",
            "https://a//",
        ] {
            assert!(normalize_origin(bad).is_none(), "{bad}")
        }
    }
    #[test]
    fn config_is_atomic_and_corruption_does_not_enable_setup() {
        let dir = tempfile::tempdir().unwrap();
        let app = App::new(dir.path().into(), dir.path().into()).unwrap();
        assert!(!app.configured());
        let valid = app.raw_config();
        app.save_config(&valid).unwrap();
        assert!(app.configured());
        assert!(app.save_config(&json!({})).is_err());
        assert_eq!(Config::load(&app.data).unwrap().raw, valid);
        fs::write(dir.path().join("config.json"), b"{").unwrap();
        assert!(App::new(dir.path().into(), dir.path().into()).is_err());
    }
}
