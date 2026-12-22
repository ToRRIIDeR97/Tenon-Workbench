use serde::Deserialize;

use super::*;

#[derive(Deserialize)]
struct Case {
    name: String,
    protocol: String,
    request: Value,
    body: Option<String>,
    error: Option<String>,
}

fn assert_cases(source: &str) -> usize {
    let mut count = 0;
    for line in source.lines() {
        let case: Case = serde_json::from_str(line).unwrap();
        let protocol = Protocol::from_id(&case.protocol).unwrap();
        let (found, error) = match body(protocol, &case.request) {
            Ok(body) => (Some(body.text), None),
            Err(error) => (None, Some(error)),
        };
        assert_eq!(error, case.error, "{}", case.name);
        assert_eq!(found, case.body, "{}", case.name);
        count += 1;
    }
    count
}

#[test]
fn builds_bodies_like_the_typescript_protocols() {
    let source = include_str!("../../../../llm/test/fixtures/encoded-requests.jsonl");
    assert!(assert_cases(source) > 100);
}

#[test]
fn limits_media_size() {
    let route = "Test";
    let decoded = "A".repeat(MAX_DECODED / 3 * 4 + 8);
    let encoded = "A".repeat(MAX_ENCODED + 4);
    let error = |data: &str| media(route, "image/png", data, IMAGES).err().unwrap();
    assert_eq!(
        error(&decoded),
        "Test media exceeds the 20971520 byte decoded limit"
    );
    assert_eq!(
        error(&encoded),
        "Test media exceeds the 29360128 byte encoded limit"
    );
}
