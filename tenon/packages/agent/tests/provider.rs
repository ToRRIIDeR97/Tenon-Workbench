use std::time::Duration;

use serde::Deserialize;
use serde_json::{json, Map, Value};
use tenon_agent::provider::{prepare, stream, Auth, Connection};
use tenon_engine::llm::aws::Credentials;
use tenon_engine::llm::{openai_defaults, resolve, Protocol};
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::TcpListener;

const NOW: f64 = 1_793_613_600_000.0;

#[derive(Deserialize)]
struct Case {
    name: String,
    protocol: String,
    model: String,
    #[serde(rename = "baseURL")]
    base_url: String,
    query: Map<String, Value>,
    auth: Value,
    layers: [Value; 3],
    #[serde(rename = "openaiVerbosity")]
    openai_verbosity: Option<bool>,
    url: Option<String>,
    headers: Option<Value>,
    body: Option<String>,
    error: Option<String>,
}

fn text(value: &Value) -> Option<String> {
    value.as_str().map(str::to_owned)
}

fn auth(auth: &Value) -> Auth {
    let aws = &auth["aws"];
    if aws.is_object() {
        return Auth::Aws(Credentials {
            region: text(&aws["region"]).unwrap(),
            access_key_id: text(&aws["accessKeyId"]).unwrap(),
            secret_access_key: text(&aws["secretAccessKey"]).unwrap(),
            session_token: text(&aws["sessionToken"]),
        });
    }
    let headers = auth["headers"].as_object().unwrap().iter();
    Auth::Headers(
        headers
            .map(|(name, value)| (name.clone(), text(value)))
            .collect(),
    )
}

fn assert_cases(source: &str) -> usize {
    let mut count = 0;
    for line in source.lines() {
        let case: Case = serde_json::from_str(line).unwrap();
        let query = case.query.iter();
        let connection = Connection {
            label: format!("test/{}", case.protocol),
            protocol: Protocol::from_id(&case.protocol).unwrap(),
            base_url: case.base_url,
            query: query
                .map(|(name, value)| (name.clone(), text(value).unwrap()))
                .collect(),
            auth: auth(&case.auth),
        };
        let [route, model, mut request] = case.layers;
        request["model"] = json!({ "id": case.model, "route": case.protocol });
        request["messages"] = json!([{
            "role": "user",
            "content": [{ "type": "text", "text": "Hi" }],
        }]);
        request["cache"] = json!("none");
        let openai = case.openai_verbosity;
        let openai = openai.map(|verbosity| openai_defaults(&case.model, verbosity));
        let openai = openai.unwrap_or_default();
        resolve(
            connection.protocol,
            &mut request,
            &[&openai, &route, &model],
        );
        match prepare(&connection, &request, NOW) {
            Ok(prepared) => {
                assert_eq!(Some(prepared.body), case.body, "{}", case.name);
                assert_eq!(Some(prepared.url), case.url, "{}", case.name);
                let headers = prepared.headers.into_iter();
                let headers = headers.map(|(name, value)| (name, json!(value)));
                let headers = Some(Value::Object(headers.collect()));
                assert_eq!(headers, case.headers, "{}", case.name);
            }
            Err(failure) => {
                assert_eq!(
                    text(&failure.reason["message"]),
                    case.error,
                    "{}",
                    case.name
                );
            }
        }
        count += 1;
    }
    count
}

#[test]
fn prepares_requests_like_typescript() {
    let source = include_str!("../../llm/test/fixtures/sent-requests.jsonl");
    assert!(assert_cases(source) > 100);
}

const FIRST: &str = r#"{"choices":[{"delta":{"content":"He"}}]}"#;
const SECOND: &str = r#"{"choices":[{"delta":{"content":"llo"}}]}"#;
const LAST: &str = r#"{"choices":[{"finish_reason":"stop"}]}"#;

fn reply(status: &str, headers: &str, body: &str) -> Vec<String> {
    let length = body.len();
    vec![format!(
        "HTTP/1.1 {status}\r\n{headers}content-length: {length}\r\nconnection: close\r\n\r\n{body}"
    )]
}

fn chunks(parts: &[&str], ended: bool) -> Vec<String> {
    let head = "HTTP/1.1 200 OK\r\ntransfer-encoding: chunked\r\nconnection: close\r\n\r\n";
    let mut pieces = vec![head.to_owned()];
    pieces.extend(
        parts
            .iter()
            .map(|part| format!("{:x}\r\n{part}\r\n", part.len())),
    );
    if ended {
        pieces.push("0\r\n\r\n".to_owned());
    }
    pieces
}

async fn run(replies: Vec<Vec<String>>) -> (String, Option<Value>, usize) {
    run_as(Protocol::OpenAiChat, replies).await
}

async fn run_as(protocol: Protocol, replies: Vec<Vec<String>>) -> (String, Option<Value>, usize) {
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let address = listener.local_addr().unwrap();
    let total = replies.len();
    let server = tokio::spawn(async move {
        for (served, pieces) in replies.into_iter().enumerate() {
            let accepted = tokio::time::timeout(Duration::from_millis(500), listener.accept());
            let Ok(Ok((mut socket, _))) = accepted.await else {
                return served;
            };
            let mut received = Vec::new();
            let mut buffer = [0; 4096];
            while !received.ends_with(b"}") {
                let count = socket.read(&mut buffer).await.unwrap();
                assert!(count > 0);
                received.extend_from_slice(&buffer[..count]);
            }
            for piece in pieces {
                if socket.write_all(piece.as_bytes()).await.is_err() {
                    break;
                }
                tokio::time::sleep(Duration::from_millis(5)).await;
            }
        }
        total
    });
    let connection = Connection {
        label: "test/openai-chat".to_owned(),
        protocol,
        base_url: format!("http://{address}/v1"),
        query: Vec::new(),
        auth: Auth::Headers(vec![(
            "authorization".to_owned(),
            Some("Bearer topsecret".to_owned()),
        )]),
    };
    let request = json!({
        "model": { "id": "model", "route": "openai-chat" },
        "messages": [{ "role": "user", "content": [{ "type": "text", "text": "Hi" }] }],
    });
    let client = reqwest::Client::builder().no_proxy().build().unwrap();
    let mut said = String::new();
    let result = stream(&client, &connection, &request, |event| {
        let event = serde_json::to_value(event).unwrap();
        match event["type"].as_str().unwrap() {
            "text-delta" => said.push_str(event["text"].as_str().unwrap()),
            "finish" => said.push('.'),
            _ => {}
        }
    });
    let failure = result.await.err().map(|failure| failure.reason);
    (said, failure, server.await.unwrap())
}

#[tokio::test]
async fn streams_events_from_split_chunks() {
    let source = format!("data: {FIRST}\n\ndata: {SECOND}\n\ndata: {LAST}\n\ndata: [DONE]\n\n");
    let (start, end) = source.split_at(60);
    let (said, failure, _) = run(vec![chunks(&[start, end], true)]).await;
    assert_eq!((said.as_str(), failure), ("Hello.", None));
}

#[tokio::test]
async fn stops_reading_after_the_final_event() {
    let done = r#"{"type":"response.completed","response":{"id":"r"}}"#;
    let pieces = chunks(&[&format!("data: {done}\n\n"), "data: {\n\n"], false);
    let (said, failure, _) = run_as(Protocol::OpenAiResponses, vec![pieces]).await;
    assert_eq!((said.as_str(), failure), (".", None));
}

#[tokio::test]
async fn retries_busy_providers_twice() {
    let busy = || reply("429 Too Many Requests", "retry-after-ms: 1\r\n", "busy");
    let answer = chunks(&[&format!("data: {FIRST}\n\ndata: {LAST}\n\n")], true);
    let (said, failure, served) = run(vec![busy(), busy(), answer.clone()]).await;
    assert_eq!((said.as_str(), failure, served), ("He.", None, 3));

    let (said, failure, served) = run(vec![busy(), busy(), busy(), answer]).await;
    let failure = failure.unwrap();
    assert_eq!((said.as_str(), served), ("", 3));
    assert_eq!(failure["_tag"], "RateLimit");
    assert_eq!(failure["http"]["body"], "busy");
}

#[tokio::test]
async fn reports_refusals_without_retrying() {
    let refused = reply("401 Unauthorized", "", "Bad key topsecret");
    let (_, failure, served) = run(vec![refused.clone(), refused]).await;
    let failure = failure.unwrap();
    assert_eq!(served, 1);
    assert_eq!(
        failure["message"],
        "Provider request failed with HTTP 401: Bad key <redacted>"
    );
    assert!(!failure.to_string().contains("topsecret"));
}

#[tokio::test]
async fn reports_broken_streams() {
    let first = format!("data: {FIRST}\n\n");
    let (said, failure, _) = run(vec![chunks(&[&first], false)]).await;
    assert_eq!(said, "He");
    assert_eq!(
        failure.unwrap()["message"],
        "Failed to read test/openai-chat stream"
    );
    let (said, failure, _) = run(vec![chunks(&[&first, "data: {\n\n"], true)]).await;
    let failure = failure.unwrap();
    assert_eq!(said, "He");
    assert_eq!(failure["message"], "Invalid test/openai-chat stream event");
    assert_eq!(failure["raw"], "{");
}

#[tokio::test]
async fn reports_unreachable_providers_without_the_key() {
    let connection = Connection {
        label: "test/gemini".to_owned(),
        protocol: Protocol::Gemini,
        base_url: "http://127.0.0.1:1/v1".to_owned(),
        query: vec![("key".to_owned(), "topsecret".to_owned())],
        auth: Auth::Headers(Vec::new()),
    };
    let client = reqwest::Client::builder().no_proxy().build().unwrap();
    let request = json!({ "model": { "id": "model" }, "messages": [] });
    let failure = stream(&client, &connection, &request, |_| {})
        .await
        .unwrap_err();
    assert_eq!(failure.reason["_tag"], "Transport");
    assert!(!failure.reason.to_string().contains("topsecret"));
}
