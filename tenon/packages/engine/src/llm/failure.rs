use std::sync::LazyLock;

use regex::Regex;
use serde_json::{json, Map, Value};

use super::overflow::is_context_overflow;
use super::url::{component, Url};
use crate::json::{js_trim, utf16_len};
use crate::time::parse_ms;

const BODY_LIMIT: usize = 16_384;
const MESSAGE_LIMIT: usize = 500;
const BASE_DELAY: f64 = 500.0;
const MAX_DELAY: f64 = 10_000.0;
const REDACTED: &str = "<redacted>";
const SENSITIVE: &str = "authorization|api[-_]?key|access[-_]?token|refresh[-_]?token|id[-_]?token|token|secret|credential|signature|x-amz-signature";
const PRIVATE_HEADERS: &[&str] = &["authorization", "cookie", "set-cookie", "x-api-key"];
const REQUEST_IDS: &[&str] = &[
    "x-request-id",
    "request-id",
    "x-amzn-requestid",
    "x-amz-request-id",
    "x-goog-request-id",
    "cf-ray",
];

fn regex(pattern: &str) -> Regex {
    Regex::new(pattern).expect("fixed patterns compile")
}

static NAME: LazyLock<Regex> = LazyLock::new(|| regex(&format!("(?i-u:{SENSITIVE})")));
static JSON_FIELD: LazyLock<Regex> =
    LazyLock::new(|| regex(&format!(r#"("(?i-u:{SENSITIVE}|key)"\s*:\s*)"[^"]*""#)));
static QUERY_FIELD: LazyLock<Regex> =
    LazyLock::new(|| regex(&format!(r#"((?i-u:{SENSITIVE}|key)=)[^&\s"]+"#)));
static POLICY: LazyLock<Regex> = LazyLock::new(|| {
    regex(r"(?i-u:content)[-_\s]?(?i-u:policy)|(?i-u:content_filter)|(?i-u:safety)")
});
static QUOTA: LazyLock<Regex> = LazyLock::new(|| {
    regex(r"(?i-u:insufficient)[-_\s]?(?i-u:quota)|(?i-u:quota)[-_\s]?(?i-u:exceeded)")
});

pub type Headers = [(String, String)];

pub struct Sent<'a> {
    pub method: &'a str,
    pub url: &'a str,
    pub headers: &'a Headers,
}

pub struct Received<'a> {
    pub status: u16,
    pub headers: &'a Headers,
    pub body: Option<&'a str>,
}

#[derive(Debug)]
pub struct Failure {
    pub reason: Value,
    pub retryable: bool,
    pub retry_after: Option<f64>,
}

fn sensitive_query(name: &str) -> bool {
    NAME.is_match(name) || name.eq_ignore_ascii_case("key") || name.eq_ignore_ascii_case("sig")
}

fn redact_url(text: &str) -> String {
    let Some(mut url) = Url::parse(text) else {
        return REDACTED.to_owned();
    };
    let mut seen: Vec<String> = Vec::new();
    let mut changed = false;
    url.query.retain_mut(|(name, value)| {
        if !sensitive_query(name) {
            return true;
        }
        changed = true;
        if seen.contains(name) {
            return false;
        }
        seen.push(name.clone());
        *value = REDACTED.to_owned();
        true
    });
    if changed {
        url.text()
    } else {
        text.to_owned()
    }
}

fn redact_headers(headers: &Headers) -> Value {
    let redacted = headers.iter().map(|(name, value)| {
        let private = PRIVATE_HEADERS.contains(&name.as_str()) || NAME.is_match(name);
        let value = if private { REDACTED } else { value };
        (name.clone(), json!(value))
    });
    Value::Object(redacted.collect())
}

fn secrets(sent: &Sent) -> Vec<String> {
    let mut values: Vec<String> = Vec::new();
    let mut add = |value: &str| {
        if utf16_len(value) >= 4 {
            for value in [value.to_owned(), component(value)] {
                if !values.contains(&value) {
                    values.push(value);
                }
            }
        }
    };
    for (_, value) in sent.headers.iter().filter(|(name, _)| NAME.is_match(name)) {
        add(value);
        let bearer = value
            .split_at_checked(6)
            .filter(|(scheme, rest)| {
                scheme.eq_ignore_ascii_case("bearer") && rest.starts_with(char::is_whitespace)
            })
            .map(|(_, rest)| rest.trim_start());
        if let Some(token) = bearer.filter(|token| !token.is_empty()) {
            add(token);
        }
    }
    if let Some(url) = Url::parse(sent.url) {
        for (name, value) in &url.query {
            if sensitive_query(name) {
                add(value);
            }
        }
    }
    values
}

fn redact_body(body: &str, sent: &Sent) -> String {
    let body = JSON_FIELD.replace_all(body, format!("${{1}}\"{REDACTED}\""));
    let body = QUERY_FIELD.replace_all(&body, format!("${{1}}{REDACTED}"));
    let secrets = secrets(sent);
    secrets.iter().fold(body.into_owned(), |body, secret| {
        body.replace(secret.as_str(), REDACTED)
    })
}

fn to_number(text: &str) -> Option<f64> {
    let text = js_trim(text);
    if text.is_empty() {
        return Some(0.0);
    }
    let radix = match text.get(..2) {
        Some("0x" | "0X") => 16,
        Some("0o" | "0O") => 8,
        Some("0b" | "0B") => 2,
        _ => {
            let plain = |byte: u8| byte.is_ascii_digit() || b"+-.eE".contains(&byte);
            let number = text.bytes().all(plain).then(|| text.parse::<f64>().ok());
            return number.flatten().filter(|number| number.is_finite());
        }
    };
    let digits = text[2..].chars().map(|digit| digit.to_digit(radix));
    let digits: Option<Vec<u32>> = digits.collect();
    let digits = digits.filter(|digits| !digits.is_empty())?;
    let add = |total: f64, digit: u32| total * f64::from(radix) + f64::from(digit);
    Some(digits.into_iter().fold(0.0, add))
}

pub(crate) fn http_date(text: &str) -> Option<f64> {
    const MONTHS: &str = "JanFebMarAprMayJunJulAugSepOctNovDec";
    let parts: Vec<&str> = text.split_whitespace().collect();
    let [_, day, month, year, clock, "GMT"] = parts[..] else {
        return parse_ms(text);
    };
    let month = MONTHS.find(month).filter(|_| month.len() == 3)? / 3 + 1;
    parse_ms(&format!("{year}-{month:02}-{day:0>2}T{clock}Z"))
}

fn retry_after(header: impl Fn(&str) -> Option<String>, now: f64) -> Option<f64> {
    if let Some(delay) = header("retry-after-ms").and_then(|value| to_number(&value)) {
        return Some(delay.max(0.0));
    }
    let value = header("retry-after").filter(|value| !value.is_empty())?;
    let delay = to_number(&value).map(|seconds| seconds * 1000.0);
    let delay = delay.or_else(|| http_date(&value).map(|date| date - now))?;
    Some(delay.max(0.0))
}

fn rate_limit(headers: &Headers, retry_after: Option<f64>) -> Option<Value> {
    let mut groups = ["limit", "remaining", "reset"].map(|kind| (kind, Map::new()));
    for (name, value) in headers {
        for (kind, group) in &mut groups {
            let openai = name
                .strip_prefix("x-ratelimit-")
                .and_then(|name| name.strip_prefix(*kind)?.strip_prefix('-'));
            let anthropic = name
                .strip_prefix("anthropic-ratelimit-")
                .and_then(|name| name.strip_suffix(*kind)?.strip_suffix('-'));
            let key = openai.or(anthropic).filter(|key| !key.is_empty());
            if let Some(key) = key {
                group.insert(key.to_owned(), json!(value));
            }
        }
    }
    let mut details = Map::new();
    details.extend(retry_after.map(|delay| ("retryAfterMs".to_owned(), json!(delay))));
    let groups = groups.into_iter().filter(|(_, group)| !group.is_empty());
    details.extend(groups.map(|(kind, group)| (kind.to_owned(), Value::Object(group))));
    (!details.is_empty()).then_some(Value::Object(details))
}

fn request_details(sent: &Sent) -> Value {
    json!({
        "method": sent.method,
        "url": redact_url(sent.url),
        "headers": redact_headers(sent.headers),
    })
}

pub fn from_status(sent: &Sent, received: &Received, now: f64) -> Failure {
    let status = received.status;
    let header = |wanted: &str| {
        let mut headers = received.headers.iter();
        let found = headers.find(|(name, _)| name == wanted);
        found.map(|(_, value)| value.clone())
    };
    let retry_after = retry_after(header, now);
    let rate_limit = rate_limit(received.headers, retry_after);
    let mut http = Map::new();
    http.insert("request".to_owned(), request_details(sent));
    http.insert(
        "response".to_owned(),
        json!({ "status": status, "headers": redact_headers(received.headers) }),
    );
    let mut body = received.body.map(|body| redact_body(body, sent));
    if let Some(text) = &mut body {
        if utf16_len(text) > BODY_LIMIT {
            let units: Vec<u16> = text.encode_utf16().take(BODY_LIMIT).collect();
            *text = String::from_utf16_lossy(&units);
            http.insert("bodyTruncated".to_owned(), json!(true));
        }
        http.insert("body".to_owned(), json!(text));
    }
    if let Some(id) = REQUEST_IDS.iter().find_map(|name| header(name)) {
        http.insert("requestId".to_owned(), json!(id));
    }
    http.extend(
        rate_limit
            .clone()
            .map(|limit| ("rateLimit".to_owned(), limit)),
    );

    let body = body.unwrap_or_default();
    let mut message = format!("Provider request failed with HTTP {status}");
    if !body.is_empty() && utf16_len(&body) <= MESSAGE_LIMIT {
        message = format!("{message}: {body}");
    }
    let (tag, extra) = if POLICY.is_match(&body) {
        ("ContentPolicy", None)
    } else {
        match status {
            401 => ("Authentication", Some(("kind", json!("invalid")))),
            403 => (
                "Authentication",
                Some(("kind", json!("insufficient-permissions"))),
            ),
            429 if QUOTA.is_match(&body) => ("QuotaExceeded", None),
            429 => ("RateLimit", rate_limit.map(|limit| ("rateLimit", limit))),
            400 | 404 | 409 | 413 | 422 => (
                "InvalidRequest",
                is_context_overflow(&body).then(|| ("classification", json!("context-overflow"))),
            ),
            500.. => ("ProviderInternal", Some(("status", json!(status)))),
            _ => ("UnknownProvider", Some(("status", json!(status)))),
        }
    };
    let retryable = matches!(tag, "RateLimit" | "ProviderInternal");
    let retry_after = retry_after.filter(|_| retryable);
    let mut reason = json!({ "_tag": tag, "message": message, "http": http });
    if let Some((name, value)) = extra {
        reason[name] = value;
    }
    if let Some(delay) = retry_after {
        reason["retryAfterMs"] = json!(delay);
    }
    Failure {
        reason,
        retryable,
        retry_after,
    }
}

pub fn invalid_request(message: &str) -> Failure {
    Failure {
        reason: json!({ "_tag": "InvalidRequest", "message": message }),
        retryable: false,
        retry_after: None,
    }
}

pub fn invalid_output(message: &str, route: &str, raw: Option<&str>) -> Failure {
    let mut reason = json!({
        "_tag": "InvalidProviderOutput",
        "message": message,
        "route": route,
    });
    if let Some(raw) = raw {
        reason["raw"] = json!(raw);
    }
    Failure {
        reason,
        retryable: false,
        retry_after: None,
    }
}

pub fn from_transport(sent: &Sent, message: &str, kind: &str) -> Failure {
    Failure {
        reason: json!({
            "_tag": "Transport",
            "message": message,
            "kind": kind,
            "url": redact_url(sent.url),
            "http": { "request": request_details(sent) },
        }),
        retryable: false,
        retry_after: None,
    }
}

impl Failure {
    pub fn retry_delay(&self, attempt: i32, random: f64) -> Option<f64> {
        if !self.retryable {
            return None;
        }
        if let Some(delay) = self.retry_after {
            return Some(delay).filter(|delay| *delay <= MAX_DELAY);
        }
        let bound = |factor: f64| (BASE_DELAY * 2_f64.powi(attempt) * factor).min(MAX_DELAY);
        Some((bound(0.8) + random * (bound(1.2) - bound(0.8))).round())
    }
}
