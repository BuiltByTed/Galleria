use super::*;
use serde_json::json;
use tokio::{
    io::{AsyncBufReadExt, AsyncWriteExt, BufReader},
    net::TcpListener,
};

const SITE: &str = "https://gallery.example";
const TO: &str = "guest@example.org";

fn config() -> Value {
    json!({
        "branding":{"siteName":"A & B <studio>", "avatarPath":"/avatar/\"test.png"},
        "email":{
            "enabled":true, "from":{"name":"Gallery", "address":"mail@example.org"},
            "smtp":{"host":"127.0.0.1","port":25,"secure":false}
        }
    })
}

#[test]
fn localized_emails_and_notifications_are_embedded() {
    let dir = std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("src/i18n/locales");
    let files = std::fs::read_dir(dir)
        .unwrap()
        .map(Result::unwrap)
        .filter(|f| f.path().extension().is_some_and(|s| s == "json"))
        .count();
    assert_eq!(files, locale::LANGUAGES.len());
    for &lang in locale::LANGUAGES {
        let config = json!({"branding":{"language":lang.to_uppercase()+"-CA"}});
        assert_eq!(locale::language(&config), lang);
        let login = locale::render(
            lang,
            "notifications.backend.failedLoginAttemptsBody",
            &json!({"userEmail":TO,"ipAddress":"192.0.2.10","location":"Paris"}),
            false,
        );
        assert!(
            login.contains(TO) && login.contains("192.0.2.10") && login.contains("Paris"),
            "{lang}"
        );
        for kind in [
            Kind::Invitation {
                token: "token",
                inviter: "Ari",
            },
            Kind::Reset {
                token: "token",
                user: None,
            },
            Kind::Test,
        ] {
            let body = content(&config, SITE, kind);
            for part in [body.subject, body.text, body.html] {
                assert!(!part.is_empty() && !part.contains("{{"), "{lang}");
            }
        }
    }
    assert_eq!(
        locale::language(&json!({"branding":{"language":"../bad"}})),
        "en"
    );
    assert_eq!(
        locale::render("xx", "email.invitation.button", &Value::Null, false),
        "Accept Invitation"
    );
    assert_eq!(
        locale::render("en", "missing", &Value::Null, false),
        "missing"
    );
}

#[test]
fn escapes_html_without_reinterpreting_user_supplied_placeholders() {
    let name = "<b>Name</b> $& {{siteName}}";
    for (kind, segment) in [
        (
            Kind::Invitation {
                token: "a/b?c",
                inviter: name,
            },
            "invite",
        ),
        (
            Kind::Reset {
                token: "a/b?c",
                user: Some(name),
            },
            "reset-password",
        ),
    ] {
        let parts = content(&config(), SITE, kind);
        let url = format!("{SITE}/{segment}/a%2Fb%3Fc");
        assert!(parts.html.contains(&url) && parts.text.contains(&url));
        assert!(parts.html.contains("A &amp; B &lt;studio&gt;"));
        assert!(
            parts
                .html
                .contains("&lt;b&gt;Name&lt;/b&gt; $&amp; {{siteName}}")
        );
        assert!(parts.html.contains("avatar/&quot;test.png"));
        assert!(parts.text.contains(name) && parts.text.contains("A & B <studio>"));
        assert!(!parts.text.contains("<strong>"));
    }
    let vars = json!({"filename":"$& {{albumName}}.jpg","albumName":"Spring"});
    assert_eq!(
        locale::render(
            "en",
            "notifications.backend.photoDownloadedBody",
            &vars,
            false
        ),
        "$& {{albumName}}.jpg from Spring was downloaded"
    );
}

#[test]
fn account_mail_has_a_single_recipient_and_no_user_injected_headers() {
    let mut cfg = config();
    assert!(valid_recipient("first.last+photos@example.org"));
    for bad in [
        "a@example.org,b@example.org",
        "x@y.org\r\nBcc: z@h.org",
        "<a@example.org>",
        "",
    ] {
        assert!(!valid_recipient(bad));
        assert!(message(&cfg, SITE, bad, Kind::Test).is_none());
    }
    cfg["branding"]["siteName"] = json!("Site\r\nBcc: b@example.org");
    cfg["email"]["from"]["name"] = json!("From\r\nCc: c@example.org");
    let mail = message(&cfg, SITE, TO, Kind::Test).unwrap();
    assert_eq!(mail.envelope().to(), &[TO.parse::<Address>().unwrap()]);
    let raw = String::from_utf8(mail.formatted()).unwrap();
    let headers = raw.split("\r\n\r\n").next().unwrap();
    assert!(!headers.contains("\r\nBcc:") && !headers.contains("\r\nCc:"));
    for mime in ["multipart/alternative", "text/plain", "text/html"] {
        assert!(raw.contains(mime));
    }
}

// Site operators may use an unauthenticated local relay, but an authenticated
// connection must fail before submitting credentials if STARTTLS is unavailable.
#[tokio::test]
async fn relay_without_starttls_never_receives_credentials() {
    for authenticate in [false, true] {
        let listener = TcpListener::bind(("127.0.0.1", 0)).await.unwrap();
        let mut cfg = config();
        cfg["email"]["smtp"]["port"] = json!(listener.local_addr().unwrap().port());
        if authenticate {
            cfg["email"]["smtp"]["auth"] = json!({"user":"sender","pass":"test"});
        }
        let smtp = transport(&cfg["email"]).await.unwrap();
        let server = tokio::spawn(async move {
            let (stream, _) = listener.accept().await.unwrap();
            let (reader, mut writer) = stream.into_split();
            let mut lines = BufReader::new(reader).lines();
            writer.write_all(b"220 localhost ESMTP\r\n").await.unwrap();
            let mut receiving = false;
            let mut recipients = 0;
            while let Some(line) = lines.next_line().await.unwrap() {
                if receiving && line != "." {
                    continue;
                }
                let reply = if line.starts_with("EHLO ") {
                    "250-localhost\r\n250 AUTH PLAIN LOGIN\r\n"
                } else if line == "QUIT" {
                    "221 Bye\r\n"
                } else if line == "STARTTLS" {
                    "502 STARTTLS unavailable\r\n"
                } else {
                    assert!(!authenticate && !line.starts_with("AUTH "));
                    if line.starts_with("RCPT TO:") {
                        recipients += 1;
                    }
                    receiving = line == "DATA";
                    if receiving {
                        "354 Ready\r\n"
                    } else {
                        "250 OK\r\n"
                    }
                };
                writer.write_all(reply.as_bytes()).await.unwrap();
                if line == "QUIT" {
                    break;
                }
            }
            recipients
        });
        let mail = message(&cfg, SITE, TO, Kind::Test).unwrap();
        let result = timeout(Duration::from_secs(5), smtp.send(mail))
            .await
            .unwrap();
        assert_eq!(result.is_ok(), !authenticate);
        let recipients = timeout(Duration::from_secs(5), server)
            .await
            .unwrap()
            .unwrap();
        assert_eq!(recipients, usize::from(!authenticate));
    }
}

#[tokio::test]
async fn refuses_disabled_or_invalid_email_configuration() {
    for (key, invalid) in [
        ("enabled", json!(false)),
        ("from", json!({"address":"one@example.org,two@example.org"})),
        ("smtp", json!({"host":"localhost","port":65536})),
        ("smtp", json!({"host":"localhost","port":0})),
        ("smtp", json!({"host":"  "})),
    ] {
        let mut email = config()["email"].clone();
        email[key] = invalid;
        assert!(transport(&email).await.is_none());
    }
}

#[test]
fn smtp_host_is_separate_from_port_and_credentials() {
    for host in [
        "mail-gateway.example",
        "relay",
        "local_smtp",
        "127.0.0.1",
        "::1",
    ] {
        assert!(valid_smtp_host(host), "{host}");
    }
    for host in [
        "smtp.example.org:25",
        "smtp://mail",
        "mail@example.org",
        "relay/dir",
        "",
        "a..b",
        r"relay\dir",
        "relay\r\n",
    ] {
        assert!(!valid_smtp_host(host), "{host}");
    }
}
