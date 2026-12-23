#![cfg(target_os = "linux")]

use std::collections::BTreeMap;
use std::fs;
use std::os::unix::fs::symlink;
use std::path::PathBuf;
use std::sync::{Arc, Mutex, PoisonError};
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use regex::Regex;
use reqwest::Url;
use serde::Deserialize;
use serde_json::{json, Map, Value};
use sha2::{Digest, Sha256};
use tenon_agent::ids;
use tenon_agent::mcp::{Notices, Problem, Servers, Setup, Shared, Status};
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::{TcpListener, TcpStream};
use tokio::sync::mpsc::{unbounded_channel, UnboundedSender};
use tokio::task::AbortHandle;

const SETTLE: Duration = Duration::from_millis(120);
const KEPT: [&str; 6] = [
    "authorization",
    "accept",
    "content-type",
    "last-event-id",
    "mcp-session-id",
    "mcp-protocol-version",
];

#[derive(Clone, Deserialize)]
struct Rule {
    on: String,
    times: Option<u32>,
    needs: Option<String>,
    delay: Option<u64>,
    status: Option<u16>,
    #[serde(default)]
    headers: BTreeMap<String, String>,
    #[serde(default)]
    body: String,
    #[serde(default)]
    hold: bool,
    #[serde(default)]
    push: Vec<String>,
}

#[derive(Deserialize)]
struct Step {
    #[serde(rename = "do")]
    action: String,
    server: Option<String>,
    name: Option<String>,
    args: Option<Value>,
    config: Option<Value>,
    abort: Option<u64>,
}

#[derive(Deserialize)]
struct Case {
    scripts: Map<String, Value>,
    config: Value,
    timeout: Option<u64>,
    signed: Option<Value>,
    browser: Option<String>,
    steps: Vec<Step>,
    found: Value,
}

struct Played {
    base: String,
    rules: Mutex<Vec<Rule>>,
    requests: Mutex<Vec<Value>>,
    held: Mutex<Vec<UnboundedSender<String>>>,
}

struct Request {
    method: String,
    target: String,
    headers: Vec<(String, String)>,
    body: String,
}

struct Root(PathBuf);

impl Drop for Root {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.0);
    }
}

#[derive(Default)]
struct Seen {
    events: Mutex<Vec<Value>>,
    visits: Mutex<Vec<Value>>,
    browser: Option<String>,
}

#[derive(Clone)]
struct Watcher(Arc<Seen>);

async fn read_request(stream: &mut TcpStream) -> Option<Request> {
    let mut data = Vec::new();
    let mut chunk = [0; 8192];
    let end = loop {
        if let Some(end) = data.windows(4).position(|part| part == b"\r\n\r\n") {
            break end;
        }
        let size = stream.read(&mut chunk).await.ok()?;
        if size == 0 {
            return None;
        }
        data.extend_from_slice(&chunk[..size]);
    };
    let head = String::from_utf8(data[..end].to_vec()).unwrap();
    let mut lines = head.split("\r\n");
    let mut first = lines.next()?.split(' ');
    let method = first.next()?.to_owned();
    let target = first.next()?.to_owned();
    let headers = lines.filter_map(|line| line.split_once(": "));
    let headers: Vec<_> = headers
        .map(|(name, value)| (name.to_lowercase(), value.to_owned()))
        .collect();
    let mut sizes = headers.iter().filter(|(name, _)| name == "content-length");
    let size = sizes.next().map_or(0, |(_, size)| size.parse().unwrap());
    let mut body = data[end + 4..].to_vec();
    while body.len() < size {
        let size = stream.read(&mut chunk).await.ok()?;
        body.extend_from_slice(&chunk[..size]);
    }
    let body = String::from_utf8(body).unwrap();
    Some(Request {
        method,
        target,
        headers,
        body,
    })
}

impl Request {
    fn header(&self, name: &str) -> Option<&str> {
        let mut headers = self.headers.iter();
        let (_, value) = headers.find(|(known, _)| known == name)?;
        Some(value)
    }
}

impl Played {
    fn rule(&self, request: &Request, message: Option<&Value>) -> Option<Rule> {
        let path = request.target.split('?').next().unwrap();
        let place = format!("{} {path}", request.method);
        let rpc = message.filter(|message| message["jsonrpc"] == "2.0");
        let rpc = rpc.map(|message| {
            let method = message["method"].as_str().unwrap_or("reply");
            format!("rpc:{method}")
        });
        let sign_in = request.header("authorization").unwrap_or_default();
        let mut rules = self.rules.lock().unwrap();
        let rule = rules.iter_mut().find(|rule| {
            (rule.on == place || Some(&rule.on) == rpc.as_ref())
                && rule.times != Some(0)
                && rule.needs.as_ref().is_none_or(|needs| needs == sign_in)
        })?;
        rule.times = rule.times.map(|times| times - 1);
        Some(rule.clone())
    }

    async fn answer(&self, mut stream: TcpStream) -> Option<()> {
        let request = read_request(&mut stream).await?;
        let is_rpc =
            request.method == "POST" && request.header("content-type") == Some("application/json");
        let message: Option<Value> = is_rpc.then(|| serde_json::from_str(&request.body).unwrap());
        let kept = request.headers.iter();
        let kept = kept.filter(|(name, _)| KEPT.contains(&name.as_str()) || name.starts_with("x-"));
        let kept: Map<_, _> = kept.map(|(k, v)| (k.clone(), json!(v))).collect();
        let body = message.clone().unwrap_or_else(|| json!(request.body));
        let on = format!("{} {}", request.method, request.target);
        self.requests
            .lock()
            .unwrap()
            .push(json!({ "on": on, "headers": kept, "body": body }));
        let Some(rule) = self.rule(&request, message.as_ref()) else {
            let answer = "HTTP/1.1 404 No\r\nconnection: close\r\ncontent-type: text/plain;charset=utf-8\r\ncontent-length: 13\r\n\r\nno such place";
            return stream.write_all(answer.as_bytes()).await.ok();
        };
        if let Some(delay) = rule.delay {
            tokio::time::sleep(Duration::from_millis(delay)).await;
        }
        let id = message.map_or(Value::Null, |message| message["id"].clone());
        let id = id.to_string();
        let fill = |text: &str| text.replace("$BASE", &self.base).replace("$ID", &id);
        for item in &rule.push {
            let item = fill(item);
            let mut held = self.held.lock().unwrap();
            held.retain(|stream| stream.send(item.clone()).is_ok());
        }
        let status = rule.status.unwrap_or(200);
        let mut head = format!("HTTP/1.1 {status} Status\r\nconnection: close\r\n");
        for (name, value) in &rule.headers {
            head += &format!("{name}: {}\r\n", fill(value));
        }
        let body = fill(&rule.body);
        if !rule.hold {
            if !rule.headers.contains_key("content-type") {
                head += "content-type: text/plain;charset=utf-8\r\n";
            }
            let answer = format!("{head}content-length: {}\r\n\r\n{body}", body.len());
            return stream.write_all(answer.as_bytes()).await.ok();
        }
        let (sender, mut pushed) = unbounded_channel();
        self.held.lock().unwrap().push(sender);
        let body = if body.is_empty() { ":\n" } else { &body };
        let answer = format!("{head}\r\n{body}");
        stream.write_all(answer.as_bytes()).await.ok()?;
        while let Some(item) = pushed.recv().await {
            stream.write_all(item.as_bytes()).await.ok()?;
        }
        Some(())
    }
}

async fn play(script: &Value) -> (Arc<Played>, AbortHandle) {
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let port = listener.local_addr().unwrap().port();
    let rules = Vec::deserialize(&script["rules"]).unwrap();
    let played = Arc::new(Played {
        base: format!("http://127.0.0.1:{port}"),
        rules: Mutex::new(rules),
        requests: Mutex::default(),
        held: Mutex::default(),
    });
    let server = played.clone();
    let running = tokio::spawn(async move {
        while let Ok((stream, _)) = listener.accept().await {
            let server = server.clone();
            tokio::spawn(async move { server.answer(stream).await });
        }
    });
    (played, running.abort_handle())
}

async fn visit(seen: Arc<Seen>, address: String) {
    let url = Url::parse(&address).unwrap();
    let field = |name: &str| {
        let mut fields = url.query_pairs();
        let (_, value) = fields.find(|(known, _)| known == name).unwrap();
        value.into_owned()
    };
    let mut back = Url::parse(&field("redirect_uri")).unwrap();
    let is_error = seen.browser.as_deref() == Some("error");
    let (name, value) = if is_error {
        ("error", "denied")
    } else {
        ("code", "the code")
    };
    back.query_pairs_mut()
        .append_pair("state", &field("state"))
        .append_pair(name, value);
    let client = reqwest::Client::builder().no_proxy().build().unwrap();
    let answer = client.get(back).send().await.unwrap();
    let status = answer.status().as_u16();
    let page = answer.text().await.unwrap();
    let page = Sha256::digest(page);
    let page: String = page.iter().map(|byte| format!("{byte:02x}")).collect();
    let visit = json!([address, status, page[..12]]);
    seen.visits.lock().unwrap().push(visit);
}

impl Notices for Watcher {
    fn publish(&self, kind: &str, data: Value) {
        self.0.events.lock().unwrap().push(json!([kind, data]));
    }

    fn log(&self, _: &str, _: &str, _: Value) {}

    async fn open(&self, url: &str) -> bool {
        let (seen, url) = (self.0.clone(), url.to_owned());
        tokio::spawn(async move {
            tokio::time::sleep(Duration::from_millis(20)).await;
            visit(seen, url).await;
        });
        self.0.browser.as_deref() != Some("broken")
    }
}

fn message_of(error: &str) -> String {
    let prefix = "OAuth completion failed: ";
    if let Some(rest) = error.strip_prefix(prefix) {
        return format!("{prefix}{}", message_of(rest));
    }
    let is_short = [
        "The server sent an ",
        "The server sent an invalid ",
        "The sign-in server sent an invalid answer",
    ];
    if is_short.iter().any(|start| error.starts_with(start)) {
        return "$INVALID".into();
    }
    error.replace("it is not a JSON error. Raw", "$INVALID. Raw")
}

fn status_of(status: &Value) -> Value {
    let mut status = status.clone();
    if status["status"] == "failed" {
        status["error"] = message_of(status["error"].as_str().unwrap()).into();
    }
    status
}

fn pairs(items: Map<String, Value>) -> Value {
    let mut items: Vec<_> = items.into_iter().collect();
    items.sort_by(|(left, _), (right, _)| left.encode_utf16().cmp(right.encode_utf16()));
    json!(items)
}

async fn take_step(
    servers: &Servers<Watcher>,
    shared: &Shared,
    config: &Value,
    step: &Step,
) -> Result<Value, Problem> {
    let server = step.server.as_deref().unwrap_or_default();
    let name = step.name.as_deref().unwrap_or_default();
    let signed_in = |status: Status| status_of(&status.to_json());
    Ok(match step.action.as_str() {
        "status" => {
            let status = servers.status().into_iter();
            let status: Vec<_> = status.map(|(name, it)| (name, status_of(&it))).collect();
            json!(status)
        }
        "tools" => {
            let mut tools = servers.tools();
            tools.sort_by(|a, b| a.key.encode_utf16().cmp(b.key.encode_utf16()));
            let tools = tools.iter().map(|tool| {
                let ask = tool.permission();
                json!([
                    tool.key,
                    tool.server,
                    tool.definition,
                    tool.description(),
                    tool.input_schema(),
                    tool.timeout.map(|timeout| timeout.as_millis() as u64),
                    {
                        "permission": ask.permission,
                        "patterns": ask.patterns,
                        "always": ask.always,
                        "metadata": ask.metadata,
                    },
                ])
            });
            tools.collect()
        }
        "instructions" => json!(servers.instructions()),
        "names" => {
            let mut names = servers.names();
            names.sort();
            json!(names)
        }
        "prompts" => pairs(servers.prompts().await),
        "resources" => pairs(servers.resources(step.server.as_deref()).await),
        "templates" => pairs(servers.resource_templates(step.server.as_deref()).await),
        "prompt" => json!(servers.prompt(server, name, step.args.clone()).await),
        "read" => json!(servers.read_resource(server, name).await),
        "call" => {
            let mut tools = servers.tools().into_iter();
            let Some(tool) = tools.find(|tool| tool.key == name) else {
                return Ok("no tool".into());
            };
            let calling = tool.call(step.args.as_ref().unwrap_or(&Value::Null));
            let patience = Duration::from_millis(step.abort.unwrap_or(60_000));
            match tokio::time::timeout(patience, calling).await {
                Ok(Ok(result)) => result,
                Ok(Err(failure)) => json!({ "error": message_of(&failure.to_string()) }),
                Err(_) => "stopped".into(),
            }
        }
        "wait" => {
            tokio::time::sleep(SETTLE).await;
            Value::Null
        }
        "add" => {
            let config = step.config.clone().unwrap();
            servers.add(server, config).await;
            Value::Null
        }
        "connect" => servers.connect(server).await.map(|()| Value::Null)?,
        "disconnect" => servers.disconnect(server).await.map(|()| Value::Null)?,
        "begin" => servers.start_sign_in(server).await?.url.into(),
        "signin" => signed_in(servers.sign_in(server).await?),
        "finish" => signed_in(servers.finish_sign_in(server, name).await?),
        "signed" => json!([
            servers.can_sign_in(server)?,
            servers.is_signed_in(server),
            servers.sign_in_status(server),
        ]),
        "header" => {
            let config = &config[server];
            let url = config["url"].as_str().unwrap();
            let header = shared.sign_in_header(server, url, config).await;
            header.map_or(Value::Null, |header| json!({ "Authorization": header }))
        }
        "forget" => {
            servers.forget_sign_in(server).unwrap();
            Value::Null
        }
        other => panic!("{other}"),
    })
}

fn cleaned(value: &Value, places: &[(String, String)]) -> Value {
    let encoded = |text: &str| {
        let text: String = Url::parse_with_params("http://a", [("a", text)])
            .unwrap()
            .into();
        text["http://a/?a=".len()..].to_owned()
    };
    let mut text = value.to_string();
    for (place, name) in places {
        text = text.replace(&encoded(place), &encoded(name));
        text = text.replace(place, name);
    }
    let masks = [
        (r#"(code_verifier=)[^&"]+"#, "${1}VERIFIER"),
        (r"(code_challenge=)[A-Za-z0-9\-_]{43}", "${1}CHALLENGE"),
        (r#"("codeVerifier":")[^"]{43}""#, "${1}VERIFIER\""),
        (r"\b[0-9a-f]{64}\b", "STATE"),
    ];
    for (mask, name) in masks {
        let mask = Regex::new(mask).unwrap();
        text = mask.replace_all(&text, name).into_owned();
    }
    serde_json::from_str(&text).unwrap()
}

fn sorted(list: &Value) -> Vec<String> {
    let list = list.as_array().unwrap().iter().cloned();
    let mut list: Vec<_> = list
        .map(|mut item| {
            item.sort_all_objects();
            item.to_string()
        })
        .collect();
    list.sort();
    list
}

fn round_expiry(stored: &mut Value) {
    let now = SystemTime::now().duration_since(UNIX_EPOCH).unwrap();
    for entry in stored.as_object_mut().unwrap().values_mut() {
        let expires = entry["tokens"]["expiresAt"].as_f64().unwrap_or(0.0);
        let left = expires - now.as_secs_f64();
        if left > 0.0 && left < 1e6 {
            let left = (left / 100.0).round() as i64 * 100;
            entry["tokens"]["expiresAt"] = format!("in {left}").into();
        } else if entry["tokens"].is_null() {
            entry.as_object_mut().unwrap().remove("tokens");
        }
    }
}

async fn check_case(line: &str) -> Vec<String> {
    let root = Root(PathBuf::from("/tmp").join(ids::ascending("tenon-mcp")));
    let place = root.0.to_str().unwrap().to_owned();
    fs::create_dir_all(root.0.join("work/inner")).unwrap();
    let own = std::env::current_exe().unwrap();
    let target = own.parent().unwrap().parent().unwrap();
    let program = target.join("examples/scripted-mcp-server");
    assert!(program.exists(), "run cargo build --examples first");
    symlink(program, root.0.join("fake")).unwrap();
    let case: Case = serde_json::from_str(line).unwrap();
    let mut played = Vec::new();
    for (index, script) in case.scripts.values().enumerate() {
        if script["stdio"] == true {
            let file = root.0.join(format!("{index}.json"));
            fs::write(file, script.to_string()).unwrap();
            played.push(None);
        } else {
            played.push(Some(play(script).await));
        }
    }
    let fill = |value: &Value| -> Value {
        let mut text = value.to_string().replace("$ROOT", &place);
        for (index, server) in played.iter().enumerate() {
            if let Some((server, _)) = server {
                text = text.replace(&format!("${index}"), &server.base);
                text = text.replace("$BASE", &server.base);
            }
        }
        serde_json::from_str(&text).unwrap()
    };
    let sign_ins = root.0.join("data/mcp-auth.json");
    fs::create_dir_all(sign_ins.parent().unwrap()).unwrap();
    if let Some(signed) = &case.signed {
        fs::write(&sign_ins, fill(signed).to_string()).unwrap();
    }
    let config = fill(&case.config);
    let seen = Arc::new(Seen {
        browser: case.browser.clone(),
        ..Seen::default()
    });
    let shared = Shared::new(sign_ins.clone(), "local").unwrap();
    let setup = Setup {
        config: config.as_object().unwrap().clone(),
        timeout_ms: case.timeout,
        folder: format!("{place}/work"),
    };
    let servers = Servers::start(shared.clone(), setup, Watcher(seen.clone())).await;
    let mut results = Vec::new();
    for step in &case.steps {
        let step = Step {
            action: step.action.clone(),
            server: step.server.clone(),
            name: step.name.clone(),
            args: step.args.clone(),
            config: step.config.as_ref().map(&fill),
            abort: step.abort,
        };
        let result = take_step(&servers, &shared, &config, &step).await;
        results.push(result.unwrap_or_else(|problem| match problem {
            Problem::NotFound(_) => json!({ "thrown": "missing" }),
            Problem::Failed(message) => json!({ "thrown": message_of(&message) }),
        }));
    }
    tokio::time::sleep(SETTLE).await;
    servers.stop().await;
    let mut places = Vec::new();
    let mut requests = Vec::new();
    for (index, server) in played.iter().enumerate() {
        if let Some((server, running)) = server {
            running.abort();
            places.push((server.base.clone(), format!("${index}")));
            let is_stream = |request: &Value| {
                let is_get = request["on"].as_str().unwrap().starts_with("GET /mcp");
                is_get && !request["headers"]["mcp-protocol-version"].is_null()
            };
            let mut asked = server.requests.lock().unwrap();
            asked.retain(|request| case.browser.is_none() || !is_stream(request));
            requests.push(json!(*asked));
            continue;
        }
        let log = root.0.join(format!("log-{index}.json"));
        let log = fs::read_to_string(log).unwrap_or_default();
        let lines = log.lines().map(serde_json::from_str::<Value>);
        let lines: Result<Vec<_>, _> = lines.collect();
        requests.push(json!(lines.unwrap()));
    }
    places.push((place.clone(), "$ROOT".to_owned()));
    let stored = fs::read_to_string(&sign_ins).unwrap_or_else(|_| "{}".to_owned());
    let mut stored = serde_json::from_str(&stored).unwrap();
    round_expiry(&mut stored);
    let mut wrong = Vec::new();
    let mut compare = |label: &str, found: &Value, expected: &Value| {
        if found != expected {
            wrong.push(format!("{label}\n  rust {found}\n  bun  {expected}"));
        }
    };
    for (at, (step, result)) in case.steps.iter().zip(&results).enumerate() {
        let label = format!("step {at} {} {:?}", step.action, step.name);
        let expected = &case.found["results"][at];
        compare(&label, &cleaned(result, &places), expected);
    }
    compare("stored", &cleaned(&stored, &places), &case.found["stored"]);
    let visits = json!(*seen.visits.lock().unwrap());
    compare("visits", &cleaned(&visits, &places), &case.found["visits"]);
    let events = json!(*seen.events.lock().unwrap());
    let mut compare_all = |label: String, found: &Value, expected: &Value| {
        let (found, expected) = (sorted(&cleaned(found, &places)), sorted(expected));
        let only = |left: &[String], right: &[String]| {
            let mut right = right.to_vec();
            let left = left.iter().filter(|item| {
                let at = right.iter().position(|other| other == *item);
                at.map(|at| right.remove(at)).is_none()
            });
            left.cloned().collect::<Vec<_>>()
        };
        if found != expected {
            let extra = only(&found, &expected).join("\n    ");
            let missing = only(&expected, &found).join("\n    ");
            wrong.push(format!(
                "{label}\n  only rust\n    {extra}\n  only bun\n    {missing}"
            ));
        }
    };
    compare_all("events".into(), &events, &case.found["events"]);
    for (index, found) in requests.iter().enumerate() {
        let expected = &case.found["requests"][index];
        compare_all(format!("requests {index}"), found, expected);
    }
    wrong
}

fn check(source: &str) {
    let lines: Vec<_> = source.lines().enumerate().collect();
    assert!(!lines.is_empty());
    let (alone, together): (Vec<_>, Vec<_>) = lines
        .into_iter()
        .partition(|(_, line)| line.contains("\"browser\":"));
    let wrong = Mutex::new(Vec::new());
    let run = |index: usize, line: &str| {
        let runtime = tokio::runtime::Builder::new_multi_thread()
            .worker_threads(2)
            .enable_all()
            .build()
            .unwrap();
        let found = runtime.block_on(check_case(line));
        let found = found
            .into_iter()
            .map(|text| format!("line {index}, {text}"));
        let mut wrong = wrong.lock().unwrap_or_else(PoisonError::into_inner);
        wrong.extend(found);
    };
    for group in together.chunks(6) {
        std::thread::scope(|scope| {
            for (index, line) in group {
                scope.spawn(|| run(*index, line));
            }
        });
    }
    for (index, line) in alone {
        run(index, line);
    }
    let wrong = wrong.into_inner().unwrap();
    assert!(wrong.is_empty(), "{}", wrong.join("\n\n"));
}

#[test]
fn connects_calls_and_signs_in_the_same_way() {
    check(include_str!("fixtures/mcp-cases.jsonl"));
}
