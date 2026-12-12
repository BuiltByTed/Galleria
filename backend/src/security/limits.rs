use crate::ApiError;
use axum::{
    http::{Method, StatusCode, header},
    response::{IntoResponse, Response},
};
use serde_json::Value;
use std::{
    collections::HashMap,
    net::IpAddr,
    sync::Mutex,
    time::{Duration, Instant},
};

const AUTH_WINDOW: Duration = Duration::from_secs(15 * 60);
const MAX_KEYS: usize = 65536;

#[derive(Hash, Eq, PartialEq, Clone, Copy, Debug)]
enum Bucket {
    Api,
    FailedAuth,
    PasswordReset,
    Passkeys,
    Google,
}

fn auth_bucket(method: &Method, path: &str) -> Option<Bucket> {
    match path {
        "/api/auth/google" if method == Method::GET => Some(Bucket::Google),
        "/api/auth-extended/password-reset/request" if method == Method::POST => {
            Some(Bucket::PasswordReset)
        }
        "/api/auth-extended/passkey/auth-options" | "/api/auth-extended/passkey/auth-verify" => {
            Some(Bucket::Passkeys)
        }
        "/api/auth-extended/login"
        | "/api/auth-extended/change-password"
        | "/api/auth/google/callback" => Some(Bucket::FailedAuth),
        _ if path.starts_with("/api/auth-extended/password-reset/")
            || path.starts_with("/api/auth-extended/mfa/") =>
        {
            Some(Bucket::FailedAuth)
        }
        _ => None,
    }
}

type Key = (Bucket, IpAddr);
struct Entry {
    expires: Instant,
    count: u64,
}

struct Counters {
    entries: HashMap<Key, Entry>,
    cleanup: Instant,
}
pub(super) struct Limits(Mutex<Counters>);

pub(super) struct Ticket {
    key: Key,
    limit: u64,
    remaining: u64,
    expires: Instant,
    window: Duration,
    blocked: bool,
}

impl Limits {
    pub(super) fn new() -> Self {
        Self(Mutex::new(Counters {
            entries: HashMap::new(),
            cleanup: Instant::now(),
        }))
    }

    pub(super) fn enter(
        &self,
        method: &Method,
        path: &str,
        ip: &str,
        config: &Value,
    ) -> Option<Ticket> {
        if method == Method::GET && path == "/api/health" {
            return None;
        }
        // Use a subnet budget for IPv6 privacy addresses, consistent with the old middleware.
        let client = match ip.parse::<IpAddr>().ok()?.to_canonical() {
            IpAddr::V6(v6) => IpAddr::V6((u128::from(v6) & (u128::MAX << 72)).into()),
            v4 => v4,
        };
        let max = config["rateLimitMaxRequests"]
            .as_u64()
            .filter(|n| *n > 0)
            .unwrap_or(100);
        let window = Duration::from_millis(
            config["rateLimitWindowMs"]
                .as_u64()
                .filter(|ms| *ms > 0 && *ms <= 2_147_483_647)
                .unwrap_or(1000),
        );
        let now = Instant::now();
        let general = self.reserve((Bucket::Api, client), max, window, now);
        if !general.blocked
            && let Some(bucket) = auth_bucket(method, path)
        {
            return Some(self.reserve((bucket, client), 10, AUTH_WINDOW, now));
        }
        Some(general)
    }

    fn reserve(&self, key: Key, limit: u64, window: Duration, now: Instant) -> Ticket {
        let mut counters = self.0.lock().unwrap_or_else(|err| err.into_inner());
        if now >= counters.cleanup {
            counters.entries.retain(|_, e| e.expires > now);
            counters.cleanup = now + Duration::from_secs(1);
        }
        // Stop new buckets from growing the process indefinitely. Existing
        // counters retain their budgets, including ongoing authentication.
        if counters.entries.len() >= MAX_KEYS && !counters.entries.contains_key(&key) {
            return Ticket {
                key,
                limit,
                remaining: 0,
                expires: counters.cleanup,
                window,
                blocked: true,
            };
        }
        let entry = counters.entries.entry(key).or_insert(Entry {
            expires: now + window,
            count: 0,
        });
        if entry.expires <= now {
            *entry = Entry {
                expires: now + window,
                count: 0,
            };
        }
        let blocked = entry.count >= limit;
        if !blocked {
            entry.count += 1;
        }
        Ticket {
            key,
            limit,
            remaining: limit.saturating_sub(entry.count),
            expires: entry.expires,
            window,
            blocked,
        }
    }

    pub(super) fn finish(&self, ticket: Ticket, response: &mut Response) {
        // Failed-auth buckets reserve a slot while a request runs. Return that
        // slot on success, but never refund into a new window after rollover.
        if !ticket.blocked && ticket.key.0 == Bucket::FailedAuth && response.status().as_u16() < 400
        {
            let mut counters = self.0.lock().unwrap_or_else(|err| err.into_inner());
            if let Some(entry) = counters.entries.get_mut(&ticket.key)
                && entry.expires == ticket.expires
            {
                entry.count = entry.count.saturating_sub(1);
            }
        }
        let headers = response.headers_mut();
        let remaining = ticket
            .expires
            .saturating_duration_since(Instant::now())
            .as_secs()
            .saturating_add(1);
        headers.insert("ratelimit-limit", ticket.limit.into());
        headers.insert("ratelimit-remaining", ticket.remaining.into());
        headers.insert("ratelimit-reset", remaining.into());
        if let Ok(policy) = format!(
            "{};w={}",
            ticket.limit,
            ticket.window.as_millis().div_ceil(1000)
        )
        .parse()
        {
            headers.insert("ratelimit-policy", policy);
        }
        if ticket.blocked {
            headers.insert(header::RETRY_AFTER, remaining.into());
        }
    }
}

impl Ticket {
    pub(super) fn rejection(&self) -> Option<Response> {
        let message = if self.key.0 == Bucket::Api {
            "Too many requests. Please try again later."
        } else {
            "Too many authentication attempts. Please try again after 15 minutes."
        };
        self.blocked
            .then(|| ApiError::new(StatusCode::TOO_MANY_REQUESTS, message).into_response())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn admissions_are_separate_and_only_failed_auth_is_refunded() {
        let limits = Limits::new();
        let reserve = |path| {
            limits
                .enter(&Method::POST, path, "192.0.2.1", &Value::Null)
                .unwrap()
        };
        for _ in 0..15 {
            let ticket = reserve("/api/auth-extended/login");
            assert!(!ticket.blocked);
            limits.finish(ticket, &mut StatusCode::OK.into_response());
        }
        for _ in 0..10 {
            let ticket = reserve("/api/auth-extended/login");
            assert!(!ticket.blocked);
            limits.finish(ticket, &mut StatusCode::UNAUTHORIZED.into_response());
            let reset = reserve("/api/auth-extended/password-reset/request");
            assert!(!reset.blocked);
            limits.finish(reset, &mut StatusCode::OK.into_response());
        }
        for path in [
            "/api/auth-extended/login",
            "/api/auth-extended/password-reset/request",
        ] {
            let ticket = reserve(path);
            let mut response = ticket.rejection().unwrap();
            limits.finish(ticket, &mut response);
            assert_eq!(response.status(), StatusCode::TOO_MANY_REQUESTS);
            assert!(response.headers().contains_key(header::RETRY_AFTER));
        }
        assert!(!reserve("/api/auth-extended/passkey/auth-options").blocked);
    }
    #[test]
    fn limits_ipv6_ranges_and_keeps_health_available() {
        let limits = Limits::new();
        let reserve = |path, ip| {
            limits.enter(
                &Method::GET,
                path,
                ip,
                &json!({"rateLimitMaxRequests":1,"rateLimitWindowMs":90000}),
            )
        };
        assert!(!reserve("/api/a", "2001:db8::1").unwrap().blocked);
        assert!(reserve("/api/b", "2001:db8::ab").unwrap().blocked);
        assert!(!reserve("/api/b", "2001:db9::ab").unwrap().blocked);
        assert!(reserve("/api/health", "2001:db8::1").is_none());
    }
    #[test]
    fn slow_success_does_not_refund_next_window() {
        let limits = Limits::new();
        let key = (Bucket::FailedAuth, "192.0.2.123".parse().unwrap());
        let now = Instant::now();
        let old = limits.reserve(key, 1, AUTH_WINDOW, now);
        let next = now + AUTH_WINDOW;
        assert!(!limits.reserve(key, 1, AUTH_WINDOW, next).blocked);
        limits.finish(old, &mut StatusCode::OK.into_response());
        assert!(limits.reserve(key, 1, AUTH_WINDOW, next).blocked);
    }
}
