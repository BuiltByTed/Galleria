//! HTTP trust boundaries shared by the API, gallery, and media routes.
mod limits;
mod logs;
mod origin;

use crate::{ApiError, ApiResult, App};
use axum::{
    Router,
    extract::{MatchedPath, Request, State},
    http::{HeaderValue, Method, StatusCode, header},
    middleware::Next,
    response::{IntoResponse, Response},
    routing::get,
};
use limits::Limits;
pub use logs::{LogWriter, log_writer};
use origin::{Policy, Proxies};

pub struct Security {
    proxies: Proxies,
    limits: Limits,
}

impl Security {
    pub fn new() -> ApiResult<Self> {
        Ok(Self {
            proxies: Proxies::parse(&std::env::var("TRUSTED_PROXIES").unwrap_or_default())?,
            limits: Limits::new(),
        })
    }
}

pub fn routes() -> Router<App> {
    Router::new()
        .route("/logs", get(logs::page))
        .route("/api/config/logs/stream", get(logs::stream))
}

fn namespace(path: &str, root: &str) -> bool {
    path == root || path.strip_prefix(root).is_some_and(|v| v.starts_with('/'))
}

pub async fn middleware(State(app): State<App>, mut req: Request, next: Next) -> Response {
    if !req.uri().path().starts_with('/') {
        let mut response = ApiError::bad("Invalid request path").into_response();
        set_headers(&mut response, true, None, false);
        return response;
    }
    let path = req.uri().path().trim_end_matches('/');
    let api = namespace(path, "/api") || namespace(path, "/notifications");
    let protected = api
        || namespace(path, "/logs")
        || namespace(path, "/optimized")
        || namespace(path, "/videos");
    let policy = Policy::new(&app);
    let cors = policy.cors(req.headers());
    let preflight = req.method() == Method::OPTIONS
        && req
            .headers()
            .contains_key(header::ACCESS_CONTROL_REQUEST_METHOD);
    let mut response = match app.security.proxies.resolve(&req) {
        Err(err) => err.into_response(),
        Ok(info) => match policy.redirect(&info, path) {
            Err(err) => err.into_response(),
            Ok(Some(target)) => {
                let suffix = req
                    .uri()
                    .path_and_query()
                    .map(|p| p.as_str())
                    .unwrap_or("/");
                if let Ok(location) = HeaderValue::from_str(&format!("{target}{suffix}")) {
                    (
                        StatusCode::PERMANENT_REDIRECT,
                        [(header::LOCATION, location)],
                    )
                        .into_response()
                } else {
                    ApiError::bad("Invalid request path").into_response()
                }
            }
            Ok(None) if preflight && cors.is_some() => StatusCode::NO_CONTENT.into_response(),
            Ok(None) if preflight => {
                ApiError::forbidden("Request origin not allowed").into_response()
            }
            Ok(None)
                if !matches!(*req.method(), Method::GET | Method::HEAD | Method::OPTIONS)
                    && !policy.write_allowed(req.headers(), &info.origin) =>
            {
                ApiError::forbidden("Request origin not allowed").into_response()
            }
            Ok(None) => {
                let ticket = if api {
                    app.security
                        .limits
                        .enter(req.method(), path, &info.ip, &policy.security)
                } else {
                    None
                };
                // A route template contains no query strings, credentials or share tokens.
                if let Some(route) = req.extensions().get::<MatchedPath>() {
                    tracing::debug!(method=%req.method(), route=route.as_str(), "HTTP request");
                }
                req.extensions_mut().insert(info);
                let mut response =
                    if let Some(rejected) = ticket.as_ref().and_then(limits::Ticket::rejection) {
                        rejected
                    } else {
                        next.run(req).await
                    };
                if let Some(ticket) = ticket {
                    app.security.limits.finish(ticket, &mut response);
                }
                response
            }
        },
    };
    set_headers(&mut response, protected, cors, preflight);
    response
}

fn set_headers(
    response: &mut Response,
    protected: bool,
    cors: Option<HeaderValue>,
    preflight: bool,
) {
    let error = !response.status().is_success();
    let headers = response.headers_mut();
    for (key, value) in [
        ("x-frame-options", "DENY"),
        ("x-content-type-options", "nosniff"),
        (
            "permissions-policy",
            "geolocation=(), microphone=(), camera=()",
        ),
        ("referrer-policy", "strict-origin"),
        (
            "strict-transport-security",
            "max-age=31536000; includeSubDomains; preload",
        ),
        ("cross-origin-resource-policy", "cross-origin"),
        ("cross-origin-opener-policy", "same-origin"),
        ("x-permitted-cross-domain-policies", "none"),
        ("x-dns-prefetch-control", "off"),
        (
            "content-security-policy",
            "default-src 'none'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'",
        ),
    ] {
        headers
            .entry(key)
            .or_insert(HeaderValue::from_static(value));
    }
    if protected && (error || !headers.contains_key(header::CACHE_CONTROL)) {
        headers.insert(
            header::CACHE_CONTROL,
            HeaderValue::from_static("private, no-store"),
        );
    }
    headers.append(header::VARY, HeaderValue::from_static("Origin"));
    if let Some(origin) = cors {
        headers.insert(header::ACCESS_CONTROL_ALLOW_ORIGIN, origin);
        headers.insert(
            header::ACCESS_CONTROL_ALLOW_CREDENTIALS,
            HeaderValue::from_static("true"),
        );
        headers.insert(
            header::ACCESS_CONTROL_EXPOSE_HEADERS,
            HeaderValue::from_static("Accept-Ranges, Content-Range, Content-Length"),
        );
        if preflight {
            headers.insert(
                header::ACCESS_CONTROL_ALLOW_METHODS,
                HeaderValue::from_static("GET, HEAD, POST, PUT, PATCH, DELETE, OPTIONS"),
            );
            headers.insert(
                header::ACCESS_CONTROL_ALLOW_HEADERS,
                HeaderValue::from_static(
                    "Content-Type, Authorization, X-Analytics-Signature, X-CSRF-Token, Cache-Control, Range, If-Range",
                ),
            );
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn headers_keep_route_csp_and_protect_failed_api_requests() {
        let mut response = StatusCode::FORBIDDEN.into_response();
        response
            .headers_mut()
            .insert(header::CACHE_CONTROL, HeaderValue::from_static("public"));
        response.headers_mut().insert(
            "content-security-policy",
            HeaderValue::from_static("default-src 'self'"),
        );
        response
            .headers_mut()
            .insert("referrer-policy", HeaderValue::from_static("no-referrer"));
        set_headers(&mut response, true, None, false);
        let headers = response.headers();
        assert_eq!(headers[header::CACHE_CONTROL], "private, no-store");
        assert_eq!(headers["content-security-policy"], "default-src 'self'");
        assert_eq!(headers["referrer-policy"], "no-referrer");
        assert!(!headers.contains_key(header::ACCESS_CONTROL_ALLOW_CREDENTIALS));
    }
    #[test]
    fn explicit_origin_on_preflight() {
        let mut response = StatusCode::NO_CONTENT.into_response();
        set_headers(
            &mut response,
            true,
            Some(HeaderValue::from_static("https://photos.example")),
            true,
        );
        assert_eq!(
            response.headers()[header::ACCESS_CONTROL_ALLOW_CREDENTIALS],
            "true"
        );
        assert_eq!(
            response.headers()[header::ACCESS_CONTROL_ALLOW_ORIGIN],
            "https://photos.example"
        );
        assert!(
            response.headers()[header::ACCESS_CONTROL_ALLOW_HEADERS]
                .to_str()
                .unwrap()
                .contains("If-Range")
        );
        assert!(
            response.headers()[header::ACCESS_CONTROL_EXPOSE_HEADERS]
                .to_str()
                .unwrap()
                .contains("Content-Range")
        );
        assert!(
            response.headers()[header::ACCESS_CONTROL_ALLOW_METHODS]
                .to_str()
                .unwrap()
                .contains("PATCH")
        );
    }

    #[tokio::test]
    async fn security_precedes_sessions_and_body_parsing() {
        use axum::{Extension, body::Body, middleware::from_fn_with_state, routing::post};
        use tower::ServiceExt;
        let dir = tempfile::tempdir().unwrap();
        let app = App::new(dir.path().to_owned(), dir.path().join("data")).unwrap();
        let service = routes()
            .route(
                "/api/check",
                post(|Extension(info): Extension<crate::RequestInfo>| async move { info.origin }),
            )
            .layer(from_fn_with_state(app.clone(), crate::session::middleware))
            .layer(from_fn_with_state(app.clone(), middleware))
            .with_state(app);
        let request = |origin: &str| {
            Request::builder()
                .method(Method::POST)
                .uri("/api/check")
                .header(header::HOST, "127.0.0.1:8080")
                .header(header::ORIGIN, origin)
                .body(Body::empty())
                .unwrap()
        };
        let denied = service
            .clone()
            .oneshot(request("https://third-party.invalid"))
            .await
            .unwrap();
        assert_eq!(denied.status(), StatusCode::FORBIDDEN);
        assert_eq!(denied.headers()[header::CACHE_CONTROL], "private, no-store");
        assert!(!denied.headers().contains_key(header::SET_COOKIE));
        let ok = service
            .clone()
            .oneshot(request("http://127.0.0.1:8080"))
            .await
            .unwrap();
        assert_eq!(ok.status(), StatusCode::OK);
        let body = axum::body::to_bytes(ok.into_body(), 1024).await.unwrap();
        assert_eq!(body, "http://127.0.0.1:8080");
        for path in ["/logs", "/api/config/logs/stream"] {
            let response = service
                .clone()
                .oneshot(
                    Request::builder()
                        .uri(path)
                        .header(header::HOST, "127.0.0.1")
                        .body(Body::empty())
                        .unwrap(),
                )
                .await
                .unwrap();
            assert_eq!(response.status(), StatusCode::UNAUTHORIZED);
            assert_eq!(
                response.headers()[header::CACHE_CONTROL],
                "private, no-store"
            );
        }
    }
}
