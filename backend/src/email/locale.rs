//! Embed the same trusted catalogs in the executable for mail and background jobs.
//! Locale names supplied by callers never become paths on disk.
use crate::App;
use regex::{Captures, Regex};
use serde_json::Value;
use std::sync::LazyLock;

macro_rules! catalogs {
    ($($code:literal),+ $(,)?) => {
        #[cfg(test)]
        pub(super) const LANGUAGES: &[&str] = &[$($code),+];

        fn catalog(language: &str) -> Option<&'static Value> {
            match language {
                $($code => {
                    static CATALOG: LazyLock<Value> = LazyLock::new(|| {
                        serde_json::from_str(include_str!(concat!("../i18n/locales/", $code, ".json")))
                            .expect(concat!("invalid embedded locale: ", $code))
                    });
                    Some(&CATALOG)
                }),+,
                _ => None,
            }
        }
    };
}

catalogs!(
    "bg", "ca", "cs", "da", "de", "el", "en", "es", "eu", "fi", "fr", "hr", "hu", "id", "it", "ja",
    "ko", "la", "lt", "ms", "my", "nl", "no", "pl", "pt", "ro", "ru", "sk", "sl", "sr", "sv", "th",
    "tl", "tr", "uk", "vi", "zh"
);

pub(super) fn language(config: &Value) -> String {
    let selected = config["branding"]["language"].as_str().unwrap_or("en");
    let base = selected
        .split(['-', '_'])
        .next()
        .unwrap_or_default()
        .to_ascii_lowercase();
    if catalog(&base).is_some() {
        base
    } else {
        "en".into()
    }
}

fn lookup(language: &str, key: &str) -> Option<&'static str> {
    key.split('.')
        .try_fold(catalog(language)?, |obj, part| obj.get(part))?
        .as_str()
        .filter(|text| !text.is_empty() && !text.starts_with("[EN] "))
}

pub(super) fn escape(input: &str) -> String {
    input
        .replace('&', "&amp;")
        .replace('<', "&lt;")
        .replace('>', "&gt;")
        .replace('"', "&quot;")
        .replace('\'', "&#39;")
}

pub(super) fn render(language: &str, key: &str, vars: &Value, html: bool) -> String {
    static SLOT: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"\{\{\s*(\w+)\s*\}\}").unwrap());
    let template = lookup(language, key)
        .or_else(|| lookup("en", key))
        .unwrap_or(key);
    // Strip only markup from the trusted template. Never parse user-provided
    // values as markup or recursively apply substitutions to them.
    let plain;
    let template = if html {
        template
    } else {
        plain = template.replace("<strong>", "").replace("</strong>", "");
        &plain
    };
    SLOT.replace_all(template, |caps: &Captures<'_>| {
        let Some(value) = vars.get(&caps[1]) else {
            return caps[0].to_owned();
        };
        let text = match value {
            Value::String(s) => s.clone(),
            Value::Array(a) => a
                .iter()
                .map(|x| {
                    x.as_str()
                        .map(str::to_owned)
                        .unwrap_or_else(|| x.to_string())
                })
                .collect::<Vec<_>>()
                .join(", "),
            v => v.to_string(),
        };
        if html { escape(&text) } else { text }
    })
    .into_owned()
}

/// Render push notification text using the site's current language.
pub fn translate(app: &App, key: &str, variables: &Value) -> String {
    let lang = language(&app.config());
    if key.contains('.') {
        render(&lang, key, variables, false)
    } else {
        render(
            &lang,
            &format!("notifications.backend.{key}"),
            variables,
            false,
        )
    }
}
