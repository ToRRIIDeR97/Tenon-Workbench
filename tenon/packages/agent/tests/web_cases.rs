use std::sync::{Arc, Mutex};

use serde_json::{json, Map, Value};
use tenon_agent::permission::{Ask, Refusal};
use tenon_agent::tools::webfetch::client;
use tenon_agent::tools::websearch::{Provider, Search};
use tenon_agent::tools::{webfetch, websearch, Host, ToolError};
use tenon_engine::context::instructions::File;
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::{TcpListener, TcpStream};

#[derive(Default)]
struct Desk {
    refuse: bool,
    asks: Mutex<Vec<Value>>,
    progress: Mutex<Vec<Value>>,
}

impl Host for Desk {
    async fn ask(&self, ask: Ask) -> Result<(), Refusal> {
        self.asks.lock().unwrap().push(json!({
            "permission": ask.permission,
            "patterns": ask.patterns,
            "always": ask.always,
            "metadata": ask.metadata,
        }));
        if self.refuse {
            return Err(Refusal::Rejected);
        }
        Ok(())
    }

    async fn progress(&self, title: Option<String>, metadata: Value) {
        self.progress.lock().unwrap().push(json!([title, metadata]));
    }

    fn publish(&self, _kind: &str, _data: Value) {}

    async fn format(&self, _file: &str) -> bool {
        false
    }

    async fn touch(&self, _file: &str) {}

    async fn diagnostics(&self) -> Map<String, Value> {
        Map::new()
    }

    fn warm(&self, _file: &str) {}

    async fn nearby_instructions(&self, _file: &str) -> Vec<File> {
        Vec::new()
    }

    async fn save_todos(&self, _todos: Value) -> Result<(), ToolError> {
        Ok(())
    }

    async fn shell_env(&self, _cwd: &str) -> Vec<(String, String)> {
        Vec::new()
    }

    async fn question(&self, _questions: Value) -> Result<Vec<Vec<String>>, ToolError> {
        Ok(Vec::new())
    }
}

fn unhex(text: &str) -> Vec<u8> {
    let pairs = (0..text.len()).step_by(2);
    let bytes = pairs.map(|at| u8::from_str_radix(&text[at..at + 2], 16).unwrap());
    bytes.collect()
}

async fn receive(socket: &mut TcpStream) -> Value {
    let mut raw = Vec::new();
    let end = loop {
        if let Some(end) = raw.windows(4).position(|part| part == b"\r\n\r\n") {
            break end;
        }
        assert_ne!(socket.read_buf(&mut raw).await.unwrap(), 0);
    };
    let head = String::from_utf8(raw[..end].to_vec()).unwrap();
    let mut lines = head.split("\r\n");
    let mut first = lines.next().unwrap().split(' ');
    let (method, path) = (first.next().unwrap(), first.next().unwrap());
    let mut headers = Map::new();
    let mut size = 0;
    for line in lines {
        let (name, value) = line.split_once(": ").unwrap();
        let name = name.to_lowercase();
        if name == "content-length" {
            size = value.parse().unwrap();
        }
        let known = [
            "accept",
            "accept-language",
            "authorization",
            "content-type",
            "user-agent",
        ];
        if known.contains(&name.as_str()) && value != "*/*" {
            headers.insert(name, value.into());
        }
    }
    while raw.len() < end + 4 + size {
        assert_ne!(socket.read_buf(&mut raw).await.unwrap(), 0);
    }
    let body = String::from_utf8(raw[end + 4..].to_vec()).unwrap();
    json!([method, path, headers, body])
}

async fn send(socket: &mut TcpStream, reply: &Value) {
    let status = reply["status"].as_u64().unwrap_or(200);
    let body = match (reply["size"].as_u64(), reply["hex"].as_str()) {
        (Some(size), _) => Some(vec![b'x'; size as usize]),
        (_, Some(hex)) => Some(unhex(hex)),
        _ => reply["body"].as_str().map(|body| body.as_bytes().to_vec()),
    };
    let mut head = format!("HTTP/1.1 {status} X\r\nConnection: close\r\n");
    let mut typed = false;
    for (name, value) in reply["headers"].as_object().into_iter().flatten() {
        typed |= name == "content-type";
        head += &format!("{name}: {}\r\n", value.as_str().unwrap());
    }
    if body.is_some() && !typed {
        head += "content-type: application/octet-stream\r\n";
    }
    let body = body.unwrap_or_default();
    let chunked = reply["chunked"] == true;
    if chunked {
        head += "transfer-encoding: chunked\r\n";
    } else if status != 204 {
        head += &format!("content-length: {}\r\n", body.len());
    }
    let _ = socket.write_all(format!("{head}\r\n").as_bytes()).await;
    for part in body.chunks(if chunked { 65_536 } else { usize::MAX }) {
        if chunked {
            let size = format!("{:x}\r\n", part.len());
            let _ = socket.write_all(size.as_bytes()).await;
        }
        let _ = socket.write_all(part).await;
        if chunked {
            let _ = socket.write_all(b"\r\n").await;
        }
    }
    if chunked {
        let _ = socket.write_all(b"0\r\n\r\n").await;
    }
}

async fn serve(listener: TcpListener, replies: Vec<Value>, requests: Arc<Mutex<Vec<Value>>>) {
    let mut replies = replies.into_iter();
    let mut stalled = Vec::new();
    loop {
        let (mut socket, _) = listener.accept().await.unwrap();
        let request = receive(&mut socket).await;
        requests.lock().unwrap().push(request);
        let reply = replies.next().unwrap_or(json!({ "status": 500 }));
        if reply["stall"] == true {
            stalled.push(socket);
        } else {
            send(&mut socket, &reply).await;
        }
    }
}

async fn replay(client: &reqwest::Client, case: &Value) -> Value {
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let host = format!("http://{}", listener.local_addr().unwrap());
    let requests = Arc::new(Mutex::new(Vec::new()));
    let replies = case["replies"].as_array().unwrap().clone();
    let server = tokio::spawn(serve(listener, replies, requests.clone()));
    let desk = Desk {
        refuse: case["refuse"] == true,
        ..Desk::default()
    };
    let args = case["args"].to_string().replace("$HOST", &host);
    let args = serde_json::from_str(&args).unwrap();
    let thread_id = case["thread"].as_str().unwrap_or("ses_a");
    let provider = Provider::choose(None, false, false, thread_id);
    let path = match provider {
        Provider::Exa => "exa",
        Provider::Parallel => "parallel",
    };
    let result = if case["tool"] == "webfetch" {
        webfetch::run(&desk, client, args).await
    } else {
        let search = Search {
            provider,
            thread_id,
            model: case["model"].as_str(),
            version: "$VERSION",
            key: None,
            url: &format!("{host}/{path}"),
        };
        websearch::run(&desk, client, &search, args).await
    };
    server.abort();
    let result = match result {
        Ok(done) => {
            let files = done.attachments.iter();
            let files = files.map(|file| json!({ "mime": file.mime, "url": file.url }));
            let output = match done.output.len() {
                long if long > 10_000 => long.into(),
                _ => Value::String(done.output),
            };
            json!({ "title": done.title, "output": output, "attachments": files.collect::<Value>() })
        }
        Err(error) => json!({ "error": error.to_string() }),
    };
    let found = json!({
        "provider": path,
        "result": result,
        "requests": *requests.lock().unwrap(),
        "asks": *desk.asks.lock().unwrap(),
        "progress": *desk.progress.lock().unwrap(),
    });
    serde_json::from_str(&found.to_string().replace(&host, "$HOST")).unwrap()
}

#[tokio::test]
async fn web_tools_match_typescript() {
    let client = client().unwrap();
    let mut wrong = 0;
    for line in include_str!("fixtures/web-cases.jsonl").lines() {
        let case: Value = serde_json::from_str(line).unwrap();
        let found = replay(&client, &case).await;
        for (key, value) in found.as_object().unwrap() {
            if *value != case[key] {
                wrong += 1;
                println!(
                    "{} {key}\n  RUST {value}\n  TS   {}",
                    case["args"], case[key]
                );
            }
        }
    }
    assert_eq!(wrong, 0);
}

#[test]
fn chooses_a_search_provider() {
    let choose = Provider::choose;
    assert_eq!(choose(Some("exa"), false, true, "ses_b"), Provider::Exa);
    assert_eq!(
        choose(Some("parallel"), true, false, "ses_a"),
        Provider::Parallel
    );
    assert_eq!(
        choose(Some("other"), true, true, "ses_a"),
        Provider::Parallel
    );
    assert_eq!(choose(None, true, false, "ses_b"), Provider::Exa);
    assert_eq!(choose(None, false, false, "ses_b"), Provider::Parallel);
}
