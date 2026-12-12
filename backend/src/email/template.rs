use super::locale::{escape, language, render};
use chrono::Local;
use serde_json::{Value, json};

pub(super) enum Kind<'a> {
    Invitation {
        token: &'a str,
        inviter: &'a str,
    },
    Reset {
        token: &'a str,
        user: Option<&'a str>,
    },
    Test,
}

pub(super) struct Content {
    pub subject: String,
    pub text: String,
    pub html: String,
}

pub(super) fn site_name(config: &Value) -> &str {
    config["branding"]["siteName"]
        .as_str()
        .filter(|s| !s.is_empty())
        .unwrap_or("Galleria")
}

pub(super) fn link(site: &str, path: &str, token: &str) -> String {
    format!("{site}/{path}/{}", crate::encoded(token))
}

pub(super) fn content(config: &Value, site: &str, kind: Kind<'_>) -> Content {
    let lang = language(config);
    let name = site_name(config);
    let (section, variables, destination) = match kind {
        Kind::Invitation { token, inviter } => (
            "invitation",
            json!({"siteName":name,"inviterName":inviter}),
            Some(link(site, "invite", token)),
        ),
        Kind::Reset { token, user } => (
            "passwordReset",
            json!({"siteName":name,"userName":user}),
            Some(link(site, "reset-password", token)),
        ),
        Kind::Test => (
            "test",
            json!({"siteName":name,"timestamp":Local::now().to_rfc3339()}),
            None,
        ),
    };
    let translate =
        |key: &str, html| render(&lang, &format!("email.{section}.{key}"), &variables, html);
    let text = |key: &str| translate(key, false);
    let html = |key: &str| translate(key, true);
    let subject = text("subject");
    let title = html("title");
    let (body, plain) = if let Some(url) = destination {
        let reset = matches!(kind, Kind::Reset { .. });
        let greeting = match kind {
            Kind::Reset { user, .. } if user.unwrap_or_default().is_empty() => "greetingFallback",
            _ => "greeting",
        };
        let (notice, warning, footer) = if reset {
            let warning_keys = ["warningExpiry", "warningIgnore", "warningNoChange"];
            let items = warning_keys
                .map(|key| format!("<li>{}</li>", html(key)))
                .join("");
            let lines = warning_keys
                .map(|key| format!("- {}", text(key)))
                .join("\n");
            (
                format!(
                    r#"<section class="warning"><strong>{}</strong><ul>{items}</ul></section>"#,
                    html("warningTitle")
                ),
                format!("{}\n{lines}", text("warningTitle")),
                ["footerAutomatic", "footerContact"],
            )
        } else {
            (
                format!("<p><strong>{}</strong></p>", html("expiry")),
                text("expiry"),
                ["footerIgnore", "footerAutomatic"],
            )
        };
        let avatar_path = config["branding"]["avatarPath"]
            .as_str()
            .filter(|s| !s.is_empty())
            .unwrap_or("/photos/avatar.png");
        let avatar = escape(&format!("{site}/{}", avatar_path.trim_start_matches('/')));
        let button = if reset { "#b91c1c" } else { "#166534" };
        let markup = format!(
            r#"<img src="{avatar}" alt="{alt}" width="80" height="80" style="border-radius:50%;object-fit:cover">
            <h1>{title}</h1><p>{hello}</p><p>{intro}</p><p>{instructions}</p>
            <a href="{href}" style="display:inline-block;padding:12px 24px;border-radius:6px;background:{button};color:white;font-weight:600;text-decoration:none">{label}</a>
            <p>{copy}</p><div class="code">{href}</div>
            {notice}
            <footer><p>{first}</p><p>{second}</p></footer>"#,
            alt = escape(name),
            hello = html(greeting),
            intro = html("body"),
            instructions = html("instructions"),
            href = escape(&url),
            label = html("button"),
            copy = html("orCopyLink"),
            first = html(footer[0]),
            second = html(footer[1])
        );
        let heading = if reset {
            subject.clone()
        } else {
            text("title")
        };
        let plain = [
            heading,
            text(greeting),
            text("body"),
            format!("{}\n{url}", text("instructions")),
            warning,
            text(footer[0]),
            text(footer[1]),
        ]
        .join("\n\n");
        (markup, plain)
    } else {
        let markup = format!(
            r#"<div class="success">{}</div><h1>{title}</h1><p>{}</p><p>{}</p><footer><p>{}</p><p>{}</p></footer>"#,
            html("success"),
            html("body1"),
            html("body2"),
            html("footerTimestamp"),
            html("footerIgnore")
        );
        let plain = [
            text("title"),
            format!("{} {}", text("success"), text("body1")),
            text("body2"),
            text("footerTimestamp"),
            text("footerIgnore"),
        ]
        .join("\n\n");
        (markup, plain)
    };
    let html = format!(
        r#"<!doctype html>
<html lang="{lang}"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>{title}</title><style>
body {{font:16px/1.6 -apple-system,BlinkMacSystemFont,"Segoe UI",sans-serif;color:#333;margin:auto;padding:20px;max-width:600px}}
main {{padding:30px;background:#f9f9f9;border-radius:8px}}
footer {{margin-top:30px;padding-top:20px;border-top:1px solid #ddd;color:#666;font-size:14px}}
.code {{word-break:break-all;padding:10px;background:#eee;font-family:monospace}}
.warning {{background:#fef2f2;border-left:4px solid #ef4444;padding:12px;margin:20px 0}}
.success {{font-size:48px;color:#166534}}
</style></head><body><main>{body}</main></body></html>"#
    );
    Content {
        subject,
        text: plain,
        html,
    }
}
