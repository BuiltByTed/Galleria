use super::metadata::Preview;
use crate::{ApiError, ApiResult};
use axum::http::HeaderValue;
use regex::{Captures, Regex};
use serde_json::Value;
use std::sync::LazyLock;

fn sources(api: &str, origin: &str) -> ApiResult<String> {
    let mut sources = "'self'".to_string();
    if !api.is_empty() && api != origin {
        // Never let an invalid persisted domain introduce another directive.
        if crate::normalize_origin(api).as_deref() != Some(api) {
            return Err(ApiError::internal("Invalid API origin"));
        }
        sources.push(' ');
        sources.push_str(api);
    }
    Ok(sources)
}

// The worker has its own policy. Its media revalidation fetches and push
// subscription renewals need network access, including on split-origin sites.
pub(super) fn worker_csp(api: &str, origin: &str) -> ApiResult<HeaderValue> {
    let sources = sources(api, origin)?;
    HeaderValue::from_str(&format!(
        "default-src 'none'; script-src 'self'; connect-src {sources}; img-src {sources}; media-src {sources}; frame-ancestors 'none'"
    )).map_err(|_| ApiError::internal("Invalid service worker policy"))
}

pub(super) fn csp(api: &str, origin: &str, nonce: &str) -> ApiResult<HeaderValue> {
    let sources = sources(api, origin)?;
    HeaderValue::from_str(&format!(
        "default-src 'self'; script-src 'self' 'nonce-{nonce}'; style-src 'self' 'unsafe-inline'; \
         worker-src 'self' blob:; img-src {sources} data: blob: https://*.basemaps.cartocdn.com https://www.gravatar.com; \
         media-src {sources} blob:; connect-src {sources}; object-src 'none'; base-uri 'self'; form-action 'self'; frame-ancestors 'none'"
    )).map_err(|_| ApiError::internal("Invalid content security policy"))
}

fn escape(text: &str) -> String {
    text.replace('&', "&amp;")
        .replace('<', "&lt;")
        .replace('>', "&gt;")
        .replace('"', "&quot;")
        .replace('\'', "&#39;")
}

// Browser code runs before the client bundle to prevent a flash of the default
// theme. Keep dynamic values in JSON and outside the JavaScript source.
const THEME: &str = r#"(function(b) {
  const root = document.documentElement;
  root.setAttribute('data-header-theme', b.headerTheme);
  root.setAttribute('data-header-dropdown-theme', b.headerDropdownTheme);
  root.setAttribute('data-photo-grid-theme', b.photoGridTheme);
  if (b.headerTheme === 'custom') {
    root.style.setProperty('--header-bg-color', b.headerBackgroundColor);
    root.style.setProperty('--header-text-color', b.headerTextColor);
    root.style.setProperty('--header-opacity', b.headerOpacity);
    root.style.setProperty('--header-blur', b.headerBlur);
    root.style.setProperty('--header-border-color', b.headerBorderColor);
    root.style.setProperty('--header-border-opacity', b.headerBorderOpacity);
  }
})(window.__RUNTIME_BRANDING__);"#;

pub(super) struct Context<'a> {
    pub api: &'a str,
    pub site: &'a str,
    pub nonce: &'a str,
    pub branding: &'a Value,
    pub preview: Option<&'a Preview>,
    pub analytics: bool,
    pub initial_data: Option<&'a Value>,
}

impl Context<'_> {
    fn script(&self) -> String {
        // An HTML parser treats a closing script tag as markup even inside
        // a valid quoted JavaScript string.
        let mut code = format!(
            "window.__RUNTIME_API_URL__ = {}; window.__RUNTIME_BRANDING__ = {}; window.__GALLERIA_ANALYTICS_ENABLED__ = {}; ",
            Value::from(self.api),
            self.branding,
            self.analytics,
        );
        if let Some(data) = self.initial_data {
            use std::fmt::Write;
            write!(code, "window.__INITIAL_DATA__ = {data}; ").unwrap();
        }
        let safe = code
            .replace('<', "\\u003c")
            .replace('\u{2028}', "\\u2028")
            .replace('\u{2029}', "\\u2029");
        format!("<script nonce=\"{}\">{safe}{THEME}</script>", self.nonce)
    }
}

pub(super) struct Page {
    pub route: String,
    pub sensitive: bool,
    gallery: bool,
}

impl Page {
    pub fn new(path: &[String]) -> Self {
        let route = path
            .first()
            .map(|s| s.to_ascii_lowercase())
            .unwrap_or_default();
        let sensitive = matches!(
            route.as_str(),
            "shared" | "invite" | "reset-password" | "admin" | "setup" | "auth" | "logs"
        );
        let gallery = matches!(
            (route.as_str(), path.len()),
            ("", 0) | ("license", 1) | ("album", 2) | ("video", 3)
        );
        Self {
            route,
            sensitive,
            gallery,
        }
    }

    pub fn render(&self, template: &str, ctx: Context<'_>) -> String {
        let branding = ctx.branding;
        let site_name = branding["siteName"].as_str().unwrap_or("Galleria");
        let language = branding["language"].as_str().unwrap_or("en");
        let title = ctx.preview.map_or_else(
            || site_name.to_owned(),
            |p| format!("{} - {site_name}", p.title),
        );
        let social_title = match ctx.preview {
            Some(p) if !p.article => format!("{} - Album", p.title),
            Some(p) => p.title.clone(),
            None => format!("{site_name} - Galleria"),
        };
        let social_site = format!("{site_name} Photography");
        let description = ctx
            .preview
            .map(|p| p.description.as_str())
            .or_else(|| branding["metaDescription"].as_str())
            .unwrap_or("Galleria");
        let keywords = branding["metaKeywords"]
            .as_str()
            .unwrap_or("photography, portfolio");
        let canonical = ctx
            .preview
            .map_or_else(|| format!("{}/", ctx.site), |p| p.url.clone());
        let homepage = ctx.initial_data.is_some_and(|initial| {
            initial["homepage"]["photos"]
                .as_array()
                .is_some_and(|items| !items.is_empty())
        });
        let image = ctx.preview.map_or_else(
            || {
                let path = if homepage {
                    "/api/preview-grid/homepage"
                } else {
                    branding["avatarPath"]
                        .as_str()
                        .unwrap_or("/photos/avatar.png")
                };
                format!("{}{path}", ctx.api)
            },
            |p| p.image.clone(),
        );
        let grid = homepage || ctx.preview.is_some_and(|p| p.grid);
        let article = ctx.preview.is_some_and(|p| p.article);
        let robots = if self.sensitive {
            "noindex, nofollow"
        } else {
            "index, follow"
        };

        // Only replace known slots in the Vite template. Literal replacements
        // keep $-sequences and placeholder names in photos and titles intact.
        static META: LazyLock<Regex> = LazyLock::new(|| {
            Regex::new(r#"<meta (name|property)="([^"]+)" content="[^"]*"\s*/?>"#).unwrap()
        });
        static ICON: LazyLock<Regex> = LazyLock::new(|| {
            Regex::new(
                r#"href="(/(?:favicon\.ico|icon-192\.png|icon-512\.png|apple-touch-icon\.png))""#,
            )
            .unwrap()
        });
        static CANONICAL: LazyLock<Regex> =
            LazyLock::new(|| Regex::new(r#"<link rel="canonical" href="[^"]*"\s*/?>"#).unwrap());
        // The original template includes an inline title placeholder. The
        // server already sets the title, so remove that exact no-op instead
        // of granting arbitrary template scripts a CSP nonce.
        static TITLE_PLACEHOLDER: LazyLock<Regex> = LazyLock::new(|| {
            Regex::new(r"<script>\s*// Set title immediately to avoid flash of placeholder text[^<]*</script>").unwrap()
        });
        static API_HINT: LazyLock<Regex> = LazyLock::new(|| {
            Regex::new(r#"<link rel="(preconnect|dns-prefetch)" href="[^"]*"\s*/?>"#).unwrap()
        });

        let template = TITLE_PLACEHOLDER.replace(template, "");
        let template = API_HINT.replace_all(&template, |caps: &Captures<'_>| {
            format!(r#"<link rel="{}" href="{}" />"#, &caps[1], escape(ctx.api))
        });
        let html = template
            .replacen(
                "<html lang=\"en\"",
                &format!("<html lang=\"{}\"", escape(language)),
                1,
            )
            .replacen(
                "<title>Galleria</title>",
                &format!("<title>{}</title>", escape(&title)),
                1,
            );
        let html = META.replace_all(&html, |caps: &Captures<'_>| {
            let value = match &caps[2] {
                "title" if ctx.preview.is_some_and(|p| !p.grid) => title.as_str(),
                "title" | "og:title" | "twitter:title" => social_title.as_str(),
                "description" | "og:description" | "twitter:description" => description,
                "keywords" => keywords,
                "author" | "apple-mobile-web-app-title" => site_name,
                "og:site_name" => social_site.as_str(),
                "robots" => robots,
                "og:type" => {
                    if article {
                        "article"
                    } else {
                        "website"
                    }
                }
                "og:url" | "twitter:url" => canonical.as_str(),
                "og:image" | "twitter:image" => image.as_str(),
                _ => return caps[0].to_owned(),
            };
            format!(
                "<meta {}=\"{}\" content=\"{}\" />",
                &caps[1],
                &caps[2],
                escape(value)
            )
        });
        let html = CANONICAL.replace(&html, |_: &Captures<'_>| {
            format!("<link rel=\"canonical\" href=\"{}\" />", escape(&canonical))
        });
        let version = branding["avatarCacheBust"].as_u64().unwrap_or(0);
        let html = ICON.replace_all(&html, |caps: &Captures<'_>| {
            format!("href=\"{}?v={version}\"", &caps[1])
        });

        let alt = if homepage {
            format!("Photography by {site_name}")
        } else {
            title
        };
        let mut extras = format!(
            "<meta property=\"og:image:alt\" content=\"{}\" />",
            escape(&alt)
        );
        if image.starts_with("https://") {
            extras.push_str(&format!(
                "<meta property=\"og:image:secure_url\" content=\"{}\" />",
                escape(&image)
            ));
        }
        if grid {
            extras.push_str(r#"<meta property="og:image:type" content="image/jpeg" /><meta property="og:image:width" content="1200" /><meta property="og:image:height" content="630" />"#);
        }
        if self.gallery
            && let Some(css) = branding["customCSS"].as_str().filter(|s| !s.is_empty())
        {
            extras.push_str(&format!(
                "<style id=\"custom-css\">{}</style>",
                css.replace('<', "\\3c ")
            ));
        }

        let html = html.replacen("</head>", &(extras + "\n</head>"), 1);
        let script = ctx.script();
        if let Some(start) = html.find("<script type=\"module\"") {
            let mut html = html;
            html.insert_str(start, &script);
            html
        } else {
            html.replacen("</head>", &(script + "</head>"), 1)
        }
    }
}
