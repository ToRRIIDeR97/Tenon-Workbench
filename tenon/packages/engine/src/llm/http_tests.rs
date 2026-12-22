use serde::Deserialize;
use serde_json::{json, Map, Value};

use super::aws::{sign, Credentials};
use super::failure::{from_status, from_transport, Failure, Received, Sent};

const NOW: f64 = 1_793_613_600_000.0;

#[derive(Deserialize)]
struct Case {
    name: String,
    url: String,
    headers: Map<String, Value>,
    body: Option<String>,
    status: Option<u16>,
    response: Option<Map<String, Value>>,
    credentials: Option<Map<String, Value>>,
    expected: Value,
}

fn pairs(headers: &Map<String, Value>) -> Vec<(String, String)> {
    let pairs = headers.iter();
    pairs
        .map(|(name, value)| (name.clone(), value.as_str().unwrap().to_owned()))
        .collect()
}

fn found(case: &Case) -> Value {
    let headers = pairs(&case.headers);
    if let Some(credentials) = &case.credentials {
        let text = |name: &str| credentials.get(name)?.as_str().map(str::to_owned);
        let credentials = Credentials {
            region: text("region").unwrap(),
            access_key_id: text("accessKeyId").unwrap(),
            secret_access_key: text("secretAccessKey").unwrap(),
            session_token: text("sessionToken"),
        };
        let body = case.body.as_deref().unwrap_or_default();
        let signed = sign(&case.url, body, &headers, &credentials, "20261102T100000Z");
        let signed = signed.unwrap().into_iter();
        return Value::Object(signed.map(|(name, value)| (name, json!(value))).collect());
    }
    let sent = Sent {
        method: "POST",
        url: &case.url,
        headers: &headers,
    };
    let received = Received {
        status: case.status.unwrap(),
        headers: &pairs(case.response.as_ref().unwrap()),
        body: Some(case.body.as_deref().unwrap_or_default()),
    };
    let failure = from_status(&sent, &received, NOW);
    let mut found = json!({ "reason": failure.reason, "retryable": failure.retryable });
    if let Some(delay) = failure.retry_after {
        found["retryAfterMs"] = json!(delay);
    }
    found
}

fn assert_cases(source: &str) -> usize {
    let mut count = 0;
    for line in source.lines() {
        let mut case: Case = serde_json::from_str(line).unwrap();
        let mut found = found(&case);
        super::tests::whole_numbers(&mut found);
        super::tests::whole_numbers(&mut case.expected);
        assert_eq!(found, case.expected, "{}", case.name);
        count += 1;
    }
    count
}

#[test]
fn handles_provider_http_like_typescript() {
    let source = include_str!("../../../llm/test/fixtures/provider-http.jsonl");
    assert!(assert_cases(source) > 100);
}

#[test]
fn waits_longer_after_each_retry() {
    let failure = |retryable, retry_after| Failure {
        reason: Value::Null,
        retryable,
        retry_after,
    };
    assert_eq!(failure(false, Some(5.0)).retry_delay(0, 0.5), None);
    assert_eq!(failure(true, Some(5.0)).retry_delay(3, 0.5), Some(5.0));
    assert_eq!(failure(true, Some(10_001.0)).retry_delay(0, 0.5), None);
    let guessed = failure(true, None);
    let delays = [(0, 0.0), (0, 1.0), (1, 0.5), (9, 0.5)];
    let delays = delays.map(|(attempt, random)| guessed.retry_delay(attempt, random).unwrap());
    assert_eq!(delays, [400.0, 600.0, 1000.0, 10_000.0]);
}

#[test]
fn hides_secrets_in_transport_failures() {
    let headers = [("authorization".to_owned(), "Bearer topsecret".to_owned())];
    let sent = Sent {
        method: "POST",
        url: "https://provider.test/v1?key=topsecret&a=1",
        headers: &headers,
    };
    let failure = from_transport(&sent, "HTTP transport failed", "Timeout");
    let url = "https://provider.test/v1?key=%3Credacted%3E&a=1";
    assert_eq!(failure.reason["url"], url);
    assert_eq!(failure.reason["http"]["request"]["url"], url);
    assert!(!failure.reason.to_string().contains("topsecret"));
    assert!(!failure.retryable);
}
