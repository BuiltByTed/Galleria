//! Localized account and test messages over SMTP. Each message has one recipient.
//! Transport errors may contain bearer links or addresses, so never expose them.
mod locale;
mod template;

use crate::App;
use lettre::{
    Address, AsyncSmtpTransport, AsyncTransport, Message, Tokio1Executor,
    message::{Mailbox, MultiPart},
    transport::smtp::{
        authentication::Credentials,
        client::{Tls, TlsParameters},
    },
};
pub use locale::translate;
use serde_json::Value;
use std::time::Duration;
use template::{Kind, content, link, site_name};
use tokio::time::timeout;

type Transport = AsyncSmtpTransport<Tokio1Executor>;
const TIMEOUT: Duration = Duration::from_secs(30);

pub fn enabled(app: &App) -> bool {
    app.config()["email"]["enabled"] == true
}

fn site_url(app: &App) -> String {
    let site = app.site_url();
    if site.is_empty() {
        "http://localhost:3000".into()
    } else {
        site.trim_end_matches('/').to_owned()
    }
}

pub fn invitation_url(app: &App, token: &str) -> String {
    link(&site_url(app), "invite", token)
}

pub async fn send_invitation(app: &App, to: &str, token: &str, inviter_name: &str) -> bool {
    send(
        app,
        to,
        Kind::Invitation {
            token,
            inviter: inviter_name,
        },
    )
    .await
}

pub async fn send_password_reset(
    app: &App,
    to: &str,
    token: &str,
    user_name: Option<&str>,
) -> bool {
    send(
        app,
        to,
        Kind::Reset {
            token,
            user: user_name,
        },
    )
    .await
}

pub async fn send_test(app: &App, to: &str) -> bool {
    send(app, to, Kind::Test).await
}

pub async fn verify(app: &App) -> Result<(), &'static str> {
    let smtp = transport(&app.config()["email"])
        .await
        .ok_or("Email service not configured")?;
    match timeout(TIMEOUT, smtp.test_connection()).await {
        Ok(Ok(true)) => Ok(()),
        _ => Err("SMTP verification failed"),
    }
}

fn mailbox(value: &str) -> Option<Address> {
    // Parse an address, never a list or a display name with embedded recipients.
    if value.len() > 254
        || value
            .chars()
            .any(|c| c.is_whitespace() || c.is_control() || ",;:<>()\"\\[]".contains(c))
    {
        return None;
    }
    value.parse().ok()
}

pub(crate) fn valid_recipient(value: &str) -> bool {
    mailbox(value).is_some()
}

fn header(value: &str) -> String {
    value.replace(char::is_control, " ").trim().to_owned()
}

fn message(config: &Value, site: &str, to: &str, kind: Kind<'_>) -> Option<Message> {
    let to = Mailbox::new(None, mailbox(to)?);
    let from = &config["email"]["from"];
    let address = mailbox(from["address"].as_str()?)?;
    let display = from["name"]
        .as_str()
        .filter(|s| !s.is_empty())
        .unwrap_or_else(|| site_name(config));
    let body = content(config, site, kind);
    Message::builder()
        .from(Mailbox::new(Some(header(display)), address))
        .to(to)
        .subject(header(&body.subject))
        .message_id(None)
        .multipart(MultiPart::alternative_plain_html(body.text, body.html))
        .ok()
}

async fn send(app: &App, to: &str, kind: Kind<'_>) -> bool {
    let config = app.config();
    if config["email"]["enabled"] != true {
        return false;
    }
    let Some(mail) = message(&config, &site_url(app), to, kind) else {
        return false;
    };
    let Some(smtp) = transport(&config["email"]).await else {
        return false;
    };
    matches!(timeout(TIMEOUT, smtp.send(mail)).await, Ok(Ok(_)))
}

/// SMTP configuration separates the host and port. Do not accept URLs,
/// userinfo or embedded ports in the host field.
pub(crate) fn valid_smtp_host(host: &str) -> bool {
    if host.parse::<std::net::IpAddr>().is_ok() {
        return true;
    }
    let domain = host.strip_suffix('.').unwrap_or(host);
    domain.len() <= 253
        && domain.split('.').all(|part| {
            (1..=63).contains(&part.len())
                && !part.starts_with('-')
                && !part.ends_with('-')
                && part
                    .bytes()
                    .all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'-' | b'_'))
        })
}

async fn transport(email: &Value) -> Option<Transport> {
    if email["enabled"] != true {
        return None;
    }
    mailbox(email["from"]["address"].as_str()?)?;
    let smtp = &email["smtp"];
    let host = smtp["host"].as_str()?;
    if !valid_smtp_host(host) {
        return None;
    }
    let host = host.to_owned();
    let secure = smtp["secure"] == true;
    let port: u16 = match &smtp["port"] {
        Value::Null => {
            if secure {
                465
            } else {
                587
            }
        }
        Value::String(s) => s.parse().ok()?,
        n => n.as_u64()?.try_into().ok()?,
    };
    if port == 0 {
        return None;
    }
    let user = smtp["auth"]["user"].as_str().unwrap_or_default();
    let pass = smtp["auth"]["pass"].as_str().unwrap_or_default();
    let credentials = (!user.is_empty()).then(|| Credentials::new(user.into(), pass.into()));
    // Loading the system certificate store can block on disk.
    tokio::task::spawn_blocking(move || {
        let params = TlsParameters::new(host.clone()).ok()?;
        let tls = if secure {
            Tls::Wrapper(params)
        } else if credentials.is_some() {
            Tls::Required(params)
        } else {
            // Support unauthenticated local mail relays and upgrade where available.
            Tls::Opportunistic(params)
        };
        let mut builder = Transport::builder_dangerous(host)
            .port(port)
            .tls(tls)
            .timeout(Some(Duration::from_secs(10)));
        if let Some(auth) = credentials {
            builder = builder.credentials(auth);
        }
        Some(builder.build())
    })
    .await
    .ok()?
}

#[cfg(test)]
mod tests;
