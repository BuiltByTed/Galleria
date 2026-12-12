//! Administrator-only metrics. No SQL or column identifiers come from clients.
use super::{OpenObserve, events};
use crate::{ApiError, ApiResult, App, Session};
use axum::{
    Extension, Json,
    extract::{OriginalUri, Query, State, rejection::QueryRejection},
    http::{StatusCode, header},
    response::IntoResponse,
};
use chrono::{NaiveDateTime, Utc};
use regex::Regex;
use serde::Deserialize;
use serde_json::{Value, json};
use std::{collections::BTreeMap, sync::LazyLock, time::Duration};

pub(super) async fn deprecated(Extension(session): Extension<Session>) -> ApiResult<()> {
    session.admin()?;
    Err(ApiError::forbidden("Use GET /api/metrics/stats instead."))
}

#[derive(Default, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct Params {
    days: Option<String>,
    timezone_offset: Option<String>,
}

struct Range {
    start: i64,
    end: i64,
    days: i64,
    offset_minutes: i32,
}

impl Range {
    fn parse(params: Params) -> Option<Self> {
        static OFFSET: LazyLock<Regex> =
            LazyLock::new(|| Regex::new(r"^[+-]?[0-9]{1,2}(?:\.[0-9]{1,2})?$").unwrap());
        let days = params.days.as_deref().unwrap_or("30");
        if days.len() > 3 || !days.bytes().all(|b| b.is_ascii_digit()) {
            return None;
        }
        let days: i64 = days.parse().ok()?;
        let raw = params.timezone_offset.as_deref().unwrap_or("0");
        if !OFFSET.is_match(raw) {
            return None;
        }
        let offset = raw.parse::<f64>().ok()?;
        if !(1..=365).contains(&days) || offset.abs() > 14. {
            return None;
        }
        let end = Utc::now().timestamp_millis() * 1000;
        Some(Self {
            start: end - days * 86_400_000_000,
            end,
            days,
            offset_minutes: (offset * 60.).round() as i32,
        })
    }
    fn filter(&self) -> String {
        format!(
            "_timestamp >= {} AND _timestamp <= {}",
            self.start, self.end
        )
    }
    fn offset(&self, to_local: bool) -> String {
        let sign = if (self.offset_minutes >= 0) == to_local {
            '+'
        } else {
            '-'
        };
        format!("{sign} INTERVAL '{}' MINUTE", self.offset_minutes.abs())
    }
}

pub(super) async fn dashboard(
    State(app): State<App>,
    Extension(session): Extension<Session>,
    OriginalUri(uri): OriginalUri,
    params: Result<Query<Params>, QueryRejection>,
) -> ApiResult<impl IntoResponse> {
    session.admin()?;
    let range = params
        .ok()
        .and_then(|Query(p)| Range::parse(p))
        .ok_or_else(|| {
            ApiError::bad("Expected 1–365 days and a timezone offset from -14 to +14 hours.")
        })?;
    let observer = OpenObserve::current(&app).ok_or_else(|| {
        ApiError::new(StatusCode::SERVICE_UNAVAILABLE, "Analytics not configured")
    })?;
    let query = Dashboard {
        client: &app.client,
        observer,
        range,
    };
    let response = match uri.path().trim_end_matches('/').rsplit('/').next() {
        Some("visitors-over-time") => query.visitors().await,
        Some("visitor-locations") => query.locations().await,
        Some("pageviews-by-hour") => query.hourly().await,
        Some("stats") => query.stats().await,
        _ => return Err(ApiError::not_found("Unknown dashboard")),
    };
    let data = response.map_err(|_| {
        tracing::warn!("OpenObserve dashboard query failed");
        ApiError::internal("Failed to retrieve metrics.")
    })?;
    Ok(([(header::CACHE_CONTROL, "private, no-store")], Json(data)))
}

struct Dashboard<'a> {
    client: &'a reqwest::Client,
    observer: OpenObserve,
    range: Range,
}

#[derive(Deserialize)]
struct Search {
    #[serde(default)]
    hits: Vec<Value>,
    #[serde(default)]
    took: Value,
}

impl Search {
    fn count(&self, key: &str) -> Value {
        self.hits
            .first()
            .map(|row| &row[key])
            .filter(|v| v.is_number())
            .cloned()
            .unwrap_or_else(|| json!(0))
    }

    // Older clients submitted full URLs. Normalize before returning data to
    // the browser and recombine totals for labels that are now equivalent.
    fn ranking(&self, field: &str, key: &str) -> Vec<Value> {
        let mut grouped = BTreeMap::new();
        for row in &self.hits {
            let label = if field == "referrer" {
                events::referrer(&row[field])
            } else {
                events::page_path(&row[field])
            };
            let count = grouped.entry(label).or_insert(0_i64);
            *count = count.saturating_add(row[key].as_i64().unwrap_or(0));
        }
        let mut groups: Vec<_> = grouped.into_iter().collect();
        groups.sort_by_key(|a| std::cmp::Reverse(a.1));
        groups
            .into_iter()
            .take(10)
            .map(|(name, n)| json!({(field): name, (key): n}))
            .collect()
    }
}

impl Dashboard<'_> {
    async fn search(&self, sql: String) -> anyhow::Result<Search> {
        let mut response = self
            .observer
            .post(self.client, "_search")
            .timeout(Duration::from_secs(15))
            .json(&json!({"query": {
                "sql": sql, "start_time": self.range.start, "end_time": self.range.end,
                "from": 0, "size": 10000, "sql_mode": "full",
            }}))
            .send()
            .await?;
        anyhow::ensure!(response.status().is_success(), "OpenObserve request failed");
        let mut body = Vec::new();
        while let Some(chunk) = response.chunk().await? {
            anyhow::ensure!(
                body.len() + chunk.len() <= 8 * 1024 * 1024,
                "Response too large"
            );
            body.extend_from_slice(&chunk);
        }
        Ok(serde_json::from_slice(&body)?)
    }

    async fn visitors(&self) -> anyhow::Result<Value> {
        let stream = &self.observer.stream;
        let filter = self.range.filter();
        let local = self.range.offset(true);
        let data = self
            .search(format!(
                r#"
          WITH normalized AS (
            SELECT date_trunc('day', to_timestamp_micros(_timestamp) {local}) AS day_local,
              replace(trim(split_part(client_ip, ',', 1)), '::ffff:', '') AS ip
            FROM "{stream}"
            WHERE client_ip IS NOT NULL AND client_ip <> '' AND client_ip <> '-' AND {filter}
          )
          SELECT day_local AS date, COUNT(DISTINCT ip) AS count FROM normalized
          GROUP BY day_local ORDER BY day_local ASC"#
            ))
            .await?;
        Ok(json!({"hits": data.hits}))
    }

    async fn locations(&self) -> anyhow::Result<Value> {
        let stream = &self.observer.stream;
        let filter = self.range.filter();
        let data = self
            .search(format!(
                r#"
          SELECT geo_latitude AS latitude, geo_longitude AS longitude,
            MAX(geo_city) AS city, MAX(geo_region) AS region, MAX(geo_country_name) AS country,
            COUNT(*) AS visit_count, COUNT(DISTINCT client_ip) AS unique_visitors
          FROM "{stream}"
          WHERE geo_latitude IS NOT NULL AND geo_longitude IS NOT NULL
            AND geo_city IS NOT NULL AND geo_city <> '' AND {filter}
          GROUP BY geo_latitude, geo_longitude ORDER BY visit_count DESC LIMIT 1000"#
            ))
            .await?;
        Ok(json!({"locations": data.hits}))
    }

    async fn hourly(&self) -> anyhow::Result<Value> {
        let stream = &self.observer.stream;
        let filter = self.range.filter();
        // Bucket locally (including fractional-hour offsets), then return UTC
        // instants. The browser renders the timestamp in the local timezone.
        let local = self.range.offset(true);
        let utc = self.range.offset(false);
        let mut data = self
            .search(format!(
                r#"
          SELECT date_trunc('hour', to_timestamp_micros(_timestamp) {local}) {utc} AS hour_local,
            COUNT(*) AS pageviews FROM "{stream}"
          WHERE event_type = 'pageview' AND {filter}
          GROUP BY hour_local ORDER BY hour_local ASC"#
            ))
            .await?;
        for row in &mut data.hits {
            if let Some(hour) = row["hour_local"].as_str() {
                let text = hour.replace(' ', "T");
                if NaiveDateTime::parse_from_str(&text, "%Y-%m-%dT%H:%M:%S%.f").is_ok() {
                    row["hour_local"] = json!(format!("{text}Z"));
                }
            }
        }
        Ok(json!({"hits": data.hits, "took": data.took}))
    }

    async fn stats(&self) -> anyhow::Result<Value> {
        let stream = &self.observer.stream;
        let all = format!(r#"FROM "{stream}" WHERE {}"#, self.range.filter());
        let pages = format!("{all} AND event_type = 'pageview'");
        let viewed = format!("{all} AND view_duration_ms IS NOT NULL");
        let (visitors, views, top_pages, referrers, events, duration, pictures) = tokio::try_join!(
            self.search(format!("SELECT COUNT(DISTINCT client_ip) AS unique_visitors {all}")),
            self.search(format!("SELECT COUNT(*) AS page_views {pages}")),
            self.search(format!("SELECT page_path, COUNT(*) AS views {pages} GROUP BY page_path ORDER BY views DESC LIMIT 1000")),
            self.search(format!("SELECT referrer, COUNT(*) AS count {pages} GROUP BY referrer ORDER BY count DESC LIMIT 1000")),
            self.search(format!("SELECT event_type, COUNT(*) AS count {all} GROUP BY event_type ORDER BY count DESC")),
            self.search(format!("SELECT SUM(view_duration_ms) AS total_duration {viewed}")),
            self.search(format!("SELECT photo_id, SUM(view_duration_ms) AS total_duration, AVG(view_duration_ms) AS avg_duration,
                COUNT(*) AS views {viewed} AND photo_id IS NOT NULL GROUP BY photo_id ORDER BY total_duration DESC LIMIT 10"))
        )?;
        Ok(json!({
            "uniqueVisitors": visitors.count("unique_visitors"),
            "pageViews": views.count("page_views"),
            "topPages": top_pages.ranking("page_path", "views"),
            "topReferrers": referrers.ranking("referrer", "count"),
            "eventTypes": events.hits,
            "totalViewDuration": duration.count("total_duration"),
            "topPicturesByDuration": pictures.hits,
            "stream": stream,
            "timeRange": { "start": self.range.start, "end": self.range.end, "days": self.range.days }
        }))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn offsets_and_query_windows_are_bounded() {
        let range = Range::parse(Params {
            days: Some("365".into()),
            timezone_offset: Some("5.75".into()),
        })
        .unwrap();
        assert_eq!(range.offset(true), "+ INTERVAL '345' MINUTE");
        assert_eq!(range.offset(false), "- INTERVAL '345' MINUTE");
        assert_eq!(range.end - range.start, 365 * 86_400_000_000);
        for day in ["0", "366", "30days", "-1", "1.0"] {
            assert!(
                Range::parse(Params {
                    days: Some(day.into()),
                    ..Default::default()
                })
                .is_none()
            );
        }
        for offset in ["15", "-15", "invalid", "NaN", "0.002"] {
            assert!(
                Range::parse(Params {
                    timezone_offset: Some(offset.into()),
                    ..Default::default()
                })
                .is_none()
            );
        }
    }

    #[test]
    fn old_private_links_are_grouped_without_credentials() {
        let result: Search = serde_json::from_value(json!({"hits":[
            {"page_path":"/shared/a", "views": 2, "referrer": "https://site.test/invite/key", "count": 1},
            {"page_path":"/shared/b", "views": 5, "referrer": "https://site.test/?token=x", "count": 3}
        ]})).unwrap();
        assert_eq!(
            result.ranking("page_path", "views"),
            vec![json!({"page_path":"/shared", "views":7})]
        );
        assert_eq!(
            result.ranking("referrer", "count"),
            vec![json!({"referrer":"https://site.test", "count":4})]
        );
    }
}
