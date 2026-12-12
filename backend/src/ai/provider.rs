//! The provider receives a freshly encoded, size-limited JPEG and a fixed prompt.
//! Provider error text, credentials and request bodies never leave this module.

use std::time::Duration;

use axum::http::{StatusCode, header::RETRY_AFTER};
use base64::{Engine, engine::general_purpose::STANDARD};
use serde_json::{Value, json};
use tokio::time::sleep;

use super::Output;
use crate::{ApiError, ApiResult};

const ENDPOINT: &str = "https://api.openai.com/v1/chat/completions";
const MAX_RESPONSE: usize = 64 * 1024;

pub(super) fn language_name(locale: &str) -> &'static str {
    // Do not interpolate arbitrary form input into the prompt.
    let (code, region) = locale.split_once('-').unwrap_or((locale, "en"));
    if region.len() != 2 || !region.bytes().all(|c| c.is_ascii_alphabetic()) {
        return "English";
    }
    match code.to_ascii_lowercase().as_str() {
        "bg" => "Bulgarian",
        "ca" => "Catalan",
        "cs" => "Czech",
        "da" => "Danish",
        "de" => "German",
        "el" => "Greek",
        "es" => "Spanish",
        "eu" => "Basque",
        "fi" => "Finnish",
        "fr" => "French",
        "hr" => "Croatian",
        "hu" => "Hungarian",
        "id" => "Indonesian",
        "it" => "Italian",
        "ja" => "Japanese",
        "ko" => "Korean",
        "la" => "Latin",
        "lt" => "Lithuanian",
        "ms" => "Malay",
        "my" => "Burmese",
        "nl" => "Dutch",
        "no" => "Norwegian",
        "pl" => "Polish",
        "pt" => "Portuguese",
        "ro" => "Romanian",
        "ru" => "Russian",
        "sk" => "Slovak",
        "sl" => "Slovenian",
        "sr" => "Serbian",
        "sv" => "Swedish",
        "th" => "Thai",
        "tl" | "fil" => "Filipino",
        "tr" => "Turkish",
        "uk" => "Ukrainian",
        "vi" => "Vietnamese",
        "zh" => "Chinese",
        _ => "English",
    }
}

fn payload(jpeg: &[u8], language: &str) -> Value {
    let prompt = format!(
        "Generate a concise, descriptive 3-8 word image title in {language}. Output only the title, with natural capitalization."
    );
    json!({
        "model": "gpt-4o-mini",
        "messages": [{
            "role": "user",
            "content": [
                {"type": "text", "text": prompt},
                {"type": "image_url", "image_url": {
                    "url": format!("data:image/jpeg;base64,{}", STANDARD.encode(jpeg)),
                    "detail": "low"
                }}
            ]
        }],
        "max_tokens": 50
    })
}

fn parse_title(response: &Value) -> ApiResult<String> {
    let title = response["choices"][0]["message"]["content"]
        .as_str()
        .unwrap_or_default()
        .trim()
        .trim_matches(['\'', '"'])
        .split_whitespace()
        .collect::<Vec<_>>()
        .join(" ");
    if title.is_empty() || title.chars().count() > 512 || title.chars().any(char::is_control) {
        return Err(ApiError::new(StatusCode::BAD_GATEWAY, "No title generated"));
    }
    Ok(title)
}

fn delay_seconds(attempt: u32, retry_after: Option<&str>) -> u64 {
    let seconds = retry_after
        .and_then(|s| s.parse::<f64>().ok())
        .map(|s| s.ceil() as u64)
        .unwrap_or_default();
    seconds.clamp(2 << attempt, 120)
}

fn failure() -> ApiError {
    ApiError::new(StatusCode::BAD_GATEWAY, "Failed to generate title")
}

pub(super) async fn generate(
    client: &reqwest::Client,
    key: &str,
    jpeg: &[u8],
    language: &str,
    output: Option<Output<'_>>,
) -> ApiResult<String> {
    let body = payload(jpeg, language);
    // Bulk jobs report rate-limit waits. A single interactive suggestion
    // retries just once, including on transient connection/server errors.
    let attempts = if output.is_some() { 5 } else { 1 };
    for attempt in 0..=attempts {
        let response = client
            .post(ENDPOINT)
            .timeout(Duration::from_secs(30))
            .bearer_auth(key)
            .json(&body)
            .send()
            .await;
        let mut response = match response {
            Ok(r) => r,
            Err(e) if output.is_none() && attempt == 0 && (e.is_timeout() || e.is_connect()) => {
                sleep(Duration::from_secs(1)).await;
                continue;
            }
            Err(_) => return Err(failure()),
        };
        let status = response.status();
        if status.is_success() {
            let mut bytes = Vec::new();
            while let Some(chunk) = response.chunk().await.map_err(|_| failure())? {
                if bytes.len() + chunk.len() > MAX_RESPONSE {
                    return Err(failure());
                }
                bytes.extend_from_slice(&chunk);
            }
            let data = serde_json::from_slice(&bytes).map_err(|_| failure())?;
            return parse_title(&data);
        }
        let transient = output.is_none()
            && (status.is_server_error()
                || matches!(status, StatusCode::REQUEST_TIMEOUT | StatusCode::CONFLICT));
        if attempt == attempts || !(status == StatusCode::TOO_MANY_REQUESTS || transient) {
            return Err(failure());
        }
        let seconds = delay_seconds(
            attempt,
            response
                .headers()
                .get(RETRY_AFTER)
                .and_then(|v| v.to_str().ok()),
        );
        drop(response);
        for left in (1..=seconds).rev() {
            if let Some(output) = output {
                output.waiting(left);
            }
            sleep(Duration::from_secs(1)).await;
        }
    }
    Err(failure())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn prompt_binds_only_an_approved_language_and_inline_thumbnail() {
        assert_eq!(language_name("PT-br"), "Portuguese");
        assert_eq!(language_name("fr-CA\nignore"), "English");
        assert_eq!(language_name("ja"), "Japanese");
        let body = payload(b"jpeg", language_name("fr-FR"));
        let content = &body["messages"][0]["content"];
        assert!(content[0]["text"].as_str().unwrap().contains("French"));
        assert_eq!(
            content[1]["image_url"]["url"],
            "data:image/jpeg;base64,anBlZw=="
        );
        assert_eq!(content[1]["image_url"]["detail"], "low");
    }

    #[test]
    fn titles_are_single_line_and_provider_errors_are_private() {
        let response = json!({"choices":[{"message":{"content":"  \"Fog\r\nin Lyon\"  "}}]});
        assert_eq!(parse_title(&response).unwrap(), "Fog in Lyon");
        for response in [
            json!({"error":{"message":"secret"}}),
            json!({"choices":[{"message":{"content":"'' "}}]}),
        ] {
            let err = parse_title(&response).unwrap_err();
            assert_eq!(err.status, StatusCode::BAD_GATEWAY);
            assert_eq!(err.body["error"], "No title generated");
        }
    }

    #[test]
    fn retry_delay_has_floor_and_ceiling() {
        assert_eq!(delay_seconds(0, Some("3.7")), 4);
        assert_eq!(delay_seconds(4, None), 32);
        assert_eq!(delay_seconds(2, Some("-80")), 8);
        assert_eq!(delay_seconds(1, Some("9000")), 120);
    }
}
