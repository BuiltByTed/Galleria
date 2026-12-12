use crate::{ApiError, ApiResult, App, RequestInfo, normalize_origin};
use axum::{
    extract::{ConnectInfo, Request},
    http::{HeaderMap, HeaderValue, uri::Authority},
};
use ipnet::IpNet;
use serde_json::Value;
use std::{
    env,
    net::{IpAddr, SocketAddr},
};
use url::{Position, Url};

pub(super) struct Proxies(Vec<IpNet>);

impl Proxies {
    pub(super) fn parse(value: &str) -> ApiResult<Self> {
        let list = match value.trim() {
            "" => "loopback,linklocal,uniquelocal",
            v if v.eq_ignore_ascii_case("none") => return Ok(Self(Vec::new())),
            v => v,
        };
        let mut proxies = Vec::new();
        for part in list.split(',').map(str::trim) {
            let entries = match part {
                "loopback" => "127.0.0.0/8,::1/128",
                "linklocal" => "169.254.0.0/16,fe80::/10",
                "uniquelocal" => "10.0.0.0/8,172.16.0.0/12,192.168.0.0/16,fc00::/7",
                cidr => cidr,
            };
            for entry in entries.split(',') {
                let network = entry
                    .parse::<IpNet>()
                    .or_else(|_| entry.parse::<IpAddr>().map(IpNet::from))
                    .map_err(|_| ApiError::bad("Invalid TRUSTED_PROXIES entry"))?;
                proxies.push(network);
            }
        }
        Ok(Self(proxies))
    }

    fn trusts(&self, ip: IpAddr) -> bool {
        self.0
            .iter()
            .any(|net| net.contains(&ip) || net.contains(&ip.to_canonical()))
    }

    pub(super) fn resolve(&self, req: &Request) -> ApiResult<RequestInfo> {
        let peer = req
            .extensions()
            .get::<ConnectInfo<SocketAddr>>()
            .map(|c| c.0.ip());
        let headers = req.headers();
        let nearest = |key: &str| -> ApiResult<Option<&str>> {
            if !peer.is_some_and(|address| self.trusts(address)) {
                return Ok(None);
            }
            headers
                .get_all(key)
                .iter()
                .next_back()
                .map(|v| {
                    v.to_str()
                        .ok()
                        .and_then(|v| v.rsplit(',').next())
                        .map(str::trim)
                        .filter(|v| !v.is_empty())
                        .ok_or_else(|| ApiError::bad("Invalid proxy header"))
                })
                .transpose()
        };
        let scheme = nearest("x-forwarded-proto")?
            .unwrap_or("http")
            .to_ascii_lowercase();
        if !matches!(scheme.as_str(), "http" | "https") {
            return Err(ApiError::bad("Invalid request origin"));
        }
        let host = nearest("x-forwarded-host")?
            .or(single(headers, "host")?)
            .or_else(|| req.uri().authority().map(|a| a.as_str()))
            // In-process router tests do not necessarily provide HTTP transport metadata.
            .or_else(|| peer.is_none().then_some("localhost"))
            .ok_or_else(|| ApiError::bad("Missing host header"))?;
        let origin = exact_origin(&format!("{scheme}://{host}"))
            .ok_or_else(|| ApiError::bad("Invalid request origin"))?;
        let ip = nearest("x-forwarded-for")?
            .and_then(|v| {
                v.parse::<IpAddr>()
                    .ok()
                    .or_else(|| v.parse::<SocketAddr>().ok().map(|s| s.ip()))
            })
            .or(peer)
            .unwrap_or(IpAddr::from([127, 0, 0, 1]))
            .to_canonical();
        Ok(RequestInfo {
            origin,
            ip: ip.to_string(),
            secure: scheme == "https",
        })
    }
}

fn single<'a>(headers: &'a HeaderMap, name: &str) -> ApiResult<Option<&'a str>> {
    let mut values = headers.get_all(name).iter();
    let value = values.next();
    if values.next().is_some() {
        return Err(ApiError::bad("Ambiguous request header"));
    }
    value
        .map(|v| {
            v.to_str()
                .map_err(|_| ApiError::bad("Invalid request header"))
        })
        .transpose()
}

// Unlike a Referer or a saved setting, an Origin/Host header cannot contain a
// path, userinfo, whitespace, wildcards, or an implicit protocol.
fn exact_origin(value: &str) -> Option<String> {
    let (scheme, host) = value.split_once("://")?;
    if !(scheme.eq_ignore_ascii_case("http") || scheme.eq_ignore_ascii_case("https"))
        || host.is_empty()
        || host.contains(['@', '/', '?', '#', '\\', ',', '%', '*'])
        || host.ends_with(':')
        || host.parse::<Authority>().is_err()
    {
        return None;
    }
    normalize_origin(value)
}

fn env_value(key: &str) -> Option<String> {
    env::var(key).ok().filter(|s| {
        !matches!(
            s.trim().to_ascii_lowercase().as_str(),
            "" | "-" | "none" | "null" | "notset"
        )
    })
}

fn allowed_origins(config: &Value, configured: bool) -> Vec<String> {
    let site = env_value("FRONTEND_DOMAIN");
    let domain = env_value("DOMAIN");
    let saved_site = configured && site.is_none() && domain.is_none();
    let extra = env_value("ALLOWED_ORIGINS");
    let mut origins: Vec<String> = [
        site,
        domain,
        env_value("BACKEND_DOMAIN"),
        env_value("API_URL"),
    ]
    .iter()
    .flatten()
    .filter_map(|s| normalize_origin(s))
    .collect();
    if let Some(value) = &extra {
        origins.extend(value.split(',').filter_map(normalize_origin));
    }
    if saved_site {
        if let Some(origin) = config["frontend"]["siteUrl"]
            .as_str()
            .and_then(normalize_origin)
        {
            origins.push(origin);
        }
        if extra.is_none()
            && let Some(list) = config["backend"]["allowedOrigins"].as_array()
        {
            origins.extend(
                list.iter()
                    .filter_map(Value::as_str)
                    .filter_map(normalize_origin),
            );
        }
    }
    origins
}

pub(super) struct Policy {
    pub(super) configured: bool,
    pub(super) site: String,
    pub(super) api: String,
    pub(super) security: Value,
    allowed: Vec<String>,
}

impl Policy {
    pub(super) fn new(app: &App) -> Self {
        let config = app.config();
        let environment = &config["environment"];
        let configured = app.configured();
        Self {
            configured,
            site: app.site_url(),
            api: app.api_url(),
            security: environment["security"].clone(),
            allowed: allowed_origins(environment, configured),
        }
    }

    // Authorize the inbound authority before deriving any URLs from it.
    // Redirect destinations are always explicit installation settings.
    pub(super) fn redirect(&self, current: &RequestInfo, path: &str) -> ApiResult<Option<String>> {
        let parsed =
            Url::parse(&current.origin).map_err(|_| ApiError::bad("Invalid request origin"))?;
        let host = &parsed[Position::BeforeHost..Position::AfterPort];
        let direct = parsed.host_str() == Some("localhost")
            || matches!(parsed.host(), Some(url::Host::Ipv4(_) | url::Host::Ipv6(_)));
        let matches = |list: &Value| {
            list.as_array().is_some_and(|list| {
                list.iter()
                    .filter_map(Value::as_str)
                    .any(|v| v.eq_ignore_ascii_case(host))
            })
        };
        let matches_url = |target: &str| {
            Url::parse(target).is_ok_and(|u| &u[Position::BeforeHost..Position::AfterPort] == host)
        };
        if matches(&self.security["redirectFrom"])
            && let Some(target) = self.security["redirectTo"]
                .as_str()
                .and_then(normalize_origin)
                .filter(|v| v.starts_with("https://") && v != &current.origin)
        {
            return Ok(Some(target));
        }
        if direct {
            return Ok(None);
        }
        let api_host = matches_url(&self.api);
        let site_host = matches_url(&self.site);
        if self.configured
            && !self.site.is_empty()
            && !site_host
            && !api_host
            && !matches(&self.security["allowedHosts"])
        {
            return Err(ApiError::bad("Invalid host header"));
        }
        if !current.secure {
            let target = if api_host || (self.site.is_empty() && path.starts_with("/api/")) {
                &self.api
            } else {
                &self.site
            };
            if target.starts_with("https://") {
                return Ok(Some(target.clone()));
            }
        }
        Ok(None)
    }

    pub(super) fn cors(&self, headers: &HeaderMap) -> Option<HeaderValue> {
        let raw = single(headers, "origin").ok()??;
        let origin = exact_origin(raw)?;
        self.allowed
            .contains(&origin)
            .then(|| HeaderValue::from_str(raw).ok())
            .flatten()
    }

    pub(super) fn write_allowed(&self, headers: &HeaderMap, current: &str) -> bool {
        let source = match single(headers, "origin") {
            Err(_) => return false,
            Ok(Some(value)) => exact_origin(value),
            Ok(None) => match single(headers, "referer") {
                Err(_) => return false,
                Ok(Some(value)) => Url::parse(value)
                    .ok()
                    .filter(|u| {
                        matches!(u.scheme(), "http" | "https")
                            && u.username().is_empty()
                            && u.password().is_none()
                    })
                    .map(|u| u.origin().ascii_serialization()),
                // CLI clients often omit browser metadata entirely.
                Ok(None) => {
                    return matches!(
                        single(headers, "sec-fetch-site"),
                        Ok(None | Some("same-origin" | "none"))
                    );
                }
            },
        };
        source.is_some_and(|o| o == current || self.allowed.contains(&o))
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use axum::{body::Body, http::header};
    use serde_json::json;

    fn policy() -> Policy {
        Policy {
            configured: true,
            site: "https://photos.example".into(),
            api: "https://api.example".into(),
            security: json!({"allowedHosts":["alias.test:9000"],"redirectFrom":["old.test"],"redirectTo":"https://photos.example"}),
            allowed: vec!["https://photos.example".into()],
        }
    }

    #[test]
    fn nearest_proxy_only() {
        let proxies = Proxies::parse("").unwrap();
        let mut request = Request::builder()
            .header("host", "localhost:3000")
            .header("x-forwarded-host", "untrusted.example, photos.example")
            .header("x-forwarded-proto", "http, HTTPS")
            .header("x-forwarded-for", "192.0.2.99, 203.0.113.1")
            .body(Body::empty())
            .unwrap();
        request.extensions_mut().insert(ConnectInfo(
            "[::ffff:127.0.0.1]:9000".parse::<SocketAddr>().unwrap(),
        ));
        let info = proxies.resolve(&request).unwrap();
        assert_eq!(info.ip, "203.0.113.1");
        assert!(info.secure);
        assert_eq!(info.origin, "https://photos.example");
        let info = Proxies::parse("none").unwrap().resolve(&request).unwrap();
        assert_eq!(info.origin, "http://localhost:3000");
        assert_eq!(info.ip, "127.0.0.1");
        assert!(
            Proxies::parse("10.0.0.0/8,192.0.2.1")
                .unwrap()
                .trusts("192.0.2.1".parse().unwrap())
        );
        assert!(Proxies::parse("garbage").is_err());
        request.extensions_mut().insert(ConnectInfo(
            "192.0.2.22:8000".parse::<SocketAddr>().unwrap(),
        ));
        assert!(!proxies.resolve(&request).unwrap().secure);
    }
    #[test]
    fn cors_and_writes() {
        let policy = policy();
        let mut headers = HeaderMap::new();
        let current = "http://local.test:3333";
        assert!(policy.write_allowed(&headers, current));
        headers.insert("sec-fetch-site", "cross-site".parse().unwrap());
        assert!(!policy.write_allowed(&headers, current));
        headers.insert(
            header::REFERER,
            "http://local.test:3333/admin".parse().unwrap(),
        );
        assert!(policy.write_allowed(&headers, current));
        for origin in [
            "null",
            "https://photos.example/path",
            "https://photos.example:444",
            "https://photos.example@other.test",
            "http://local.test:80",
            "https://photos.example.evil.test",
        ] {
            headers.insert(header::ORIGIN, origin.parse().unwrap());
            assert!(!policy.write_allowed(&headers, current));
            assert!(policy.cors(&headers).is_none());
        }
        headers.insert(header::ORIGIN, current.parse().unwrap());
        assert!(policy.write_allowed(&headers, current));
        assert!(policy.cors(&headers).is_none());
        headers.insert(
            header::ORIGIN,
            "https://photos.example:443".parse().unwrap(),
        );
        assert!(policy.write_allowed(&headers, current));
        assert!(policy.cors(&headers).is_some());
        headers.append(header::ORIGIN, "https://evil.test".parse().unwrap());
        assert!(!policy.write_allowed(&headers, current));
    }
    #[test]
    fn reject_unknown_hosts_and_redirect_only_to_configured_origins() {
        let p = policy();
        let check = |origin: &str| {
            p.redirect(
                &RequestInfo {
                    origin: origin.into(),
                    ip: "127.0.0.1".into(),
                    secure: origin.starts_with("https:"),
                },
                "/api/health",
            )
        };
        assert!(check("http://evil.test").is_err());
        assert_eq!(
            check("http://api.example").unwrap().as_deref(),
            Some("https://api.example")
        );
        assert_eq!(
            check("http://old.test").unwrap().as_deref(),
            Some("https://photos.example")
        );
        assert_eq!(
            check("http://alias.test:9000").unwrap().as_deref(),
            Some("https://photos.example")
        );
        assert!(check("http://127.0.0.1:3000").unwrap().is_none());
        assert!(check("https://photos.example").unwrap().is_none());
    }
}
