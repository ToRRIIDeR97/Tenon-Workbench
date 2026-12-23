use std::sync::LazyLock;

use regex::RegexSet;
use serde_json::Value;

use super::history::is_error;
use crate::llm::failure::http_date;

pub const MAX_RETRIES: u32 = 5;
const MAX_DELAY: f64 = 2_147_483_647.0;
const MAX_DELAY_WITHOUT_HEADERS: f64 = 30_000.0;

static RETRYABLE: LazyLock<RegexSet> = LazyLock::new(|| {
    let patterns = [
        "429|500|502|503|504|524",
        "rate increased too quickly|rate limit|rate-limit|rate_limit|too many requests",
        "overloaded|service unavailable|service_unavailable|service-unavailable|internal error|internal_error|internal server error|server error|server_error|server-error|provider returned error|provider_returned_error|provider-returned-error",
        r"terminated|fetch failed|failed to fetch|network[-_\s]error|upstream connect|connection error|connection refused|connection lost|socket connection was closed|socket hang up|reset before headers|getaddrinfo|enotfound|eai_again|econnrefused|econnreset|etimedout",
        r"^timeout$|\b(?:request|response|connection|network|stream|read) (?:timeout|timed out|time out)\b",
        "try your request again|retry your request|resource exhausted|resource_exhausted",
        r"\btry again (?:later|in\b)|\b(?:currently|temporarily) at capacity\b",
    ];
    RegexSet::new(patterns.map(|pattern| format!("(?i-u){pattern}")))
        .expect("fixed patterns compile")
});

fn parse_float(text: &str) -> Option<f64> {
    let text = text.trim_start();
    let unsigned = text.strip_prefix(['+', '-']).unwrap_or(text);
    if unsigned.starts_with("Infinity") {
        let negative = text.starts_with('-');
        return Some(if negative {
            f64::NEG_INFINITY
        } else {
            f64::INFINITY
        });
    }
    let digits = |text: &str| text.bytes().take_while(u8::is_ascii_digit).count();
    let mut end = digits(unsigned);
    if unsigned[end..].starts_with('.') {
        let fraction = digits(&unsigned[end + 1..]);
        if end + fraction == 0 {
            return None;
        }
        end += 1 + fraction;
    }
    if unsigned[end..].starts_with(['e', 'E']) {
        let sign = usize::from(unsigned[end + 1..].starts_with(['+', '-']));
        let power = digits(&unsigned[end + 1 + sign..]);
        if power > 0 {
            end += 1 + sign + power;
        }
    }
    text[..text.len() - unsigned.len() + end].parse().ok()
}

pub fn delay(attempt: u32, error: &Value, random: f64, now: f64) -> f64 {
    let base = 2_000.0 * 2f64.powi(attempt as i32 - 1);
    let growing = (base + base * 0.25 * random).ceil();
    let headers = &error["data"]["responseHeaders"];
    if !is_error(error, "APIError") || !headers.is_object() {
        return growing.min(MAX_DELAY_WITHOUT_HEADERS);
    }
    let header = |name: &str| headers[name].as_str().filter(|value| !value.is_empty());
    let asked = header("retry-after-ms").and_then(parse_float).or_else(|| {
        let value = header("retry-after")?;
        let seconds = parse_float(value).map(|seconds| (seconds * 1_000.0).ceil());
        let until = || http_date(value).map(|date| date - now);
        seconds.or_else(|| until().filter(|wait| *wait > 0.0).map(f64::ceil))
    });
    asked.unwrap_or(growing).min(MAX_DELAY)
}

fn is_retryable_text(text: &str) -> bool {
    RETRYABLE.is_match(text)
}

pub fn reason(error: &Value) -> Option<String> {
    if is_error(error, "ContextOverflowError") {
        return None;
    }
    let data = &error["data"];
    let message = data["message"].as_str()?;
    if is_error(error, "APIError") {
        let server = data["statusCode"]
            .as_f64()
            .is_some_and(|status| status >= 500.0);
        let body = data["responseBody"].as_str();
        let retryable = data["isRetryable"] == true
            || server
            || is_retryable_text(message)
            || body.is_some_and(is_retryable_text);
        let overloaded = message.contains("Overloaded");
        let shown = if overloaded {
            "Provider is overloaded"
        } else {
            message
        };
        return retryable.then(|| shown.to_owned());
    }
    let lower = message.to_lowercase();
    if lower.contains("too_many_requests") {
        return Some("Too Many Requests".to_owned());
    }
    if lower.contains("exhausted") || lower.contains("unavailable") {
        return Some("Provider is overloaded".to_owned());
    }
    is_retryable_text(message).then(|| message.to_owned())
}
