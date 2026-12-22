#![cfg(unix)]

use std::collections::BTreeMap;
use std::fs;
use std::future::Future;
use std::path::{Path, PathBuf};
use std::pin::Pin;
use std::sync::{Arc, Mutex};
use std::task::{Context, Poll, Waker};

use serde::Deserialize;
use serde_json::{json, Map, Value};
use tenon_agent::ids;
use tenon_agent::permission::{from_config, Ask, Caller, Permissions, Refusal, Reply};
use tenon_agent::tools::paths::Folder;
use tenon_agent::tools::truncate::{finish, Limits, MAX_BYTES, MAX_LINES};
use tenon_agent::tools::{edit, patch, write, Host};
use tenon_engine::json::stringify;

#[derive(Deserialize)]
struct Step {
    tool: String,
    args: Value,
    refuse: Option<usize>,
    feedback: Option<String>,
    issues: Map<String, Value>,
}

#[derive(Deserialize)]
struct Case {
    worktree: String,
    delegate: bool,
    files: BTreeMap<String, String>,
    steps: Vec<Step>,
    results: Vec<Value>,
}

struct Root(PathBuf);

impl Drop for Root {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.0);
    }
}

impl Root {
    fn new(files: &BTreeMap<String, String>) -> Self {
        let id = ids::ascending("evt");
        let path = Path::new("/tmp").join(format!("tenon-tools-{}", &id[id.len() - 6..]));
        fs::create_dir_all(path.join("work/app")).unwrap();
        fs::create_dir_all(path.join("other")).unwrap();
        let root = Self(fs::canonicalize(path).unwrap());
        let link = |target: &str, name: &str| {
            std::os::unix::fs::symlink(root.0.join(target), root.0.join(name)).unwrap()
        };
        link("other", "work/app/link");
        link("work/a.txt", "work/app/linked.txt");
        link("loop", "loop");
        for (file, text) in files {
            fs::write(root.0.join(file), text).unwrap();
        }
        root
    }

    fn text(&self) -> &str {
        self.0.to_str().unwrap()
    }

    fn fill(&self, value: &Value) -> Value {
        let text = value.to_string().replace("$ROOT", self.text());
        serde_json::from_str(&text.replace("$LONG", &"x".repeat(60_000))).unwrap()
    }

    fn plain(&self, value: Value) -> Value {
        let text = stringify(&value).replace(self.text(), "$ROOT");
        let text = text.replace(&self.text()[1..], "$BASE");
        let mut plain = String::new();
        let mut rest = text.as_str();
        while let Some(start) = rest.find(&"x".repeat(1000)) {
            let end = rest[start..]
                .find(|c| c != 'x')
                .map_or(rest.len(), |at| start + at);
            plain += &rest[..start];
            plain += &format!("$X{}", end - start);
            rest = &rest[end..];
        }
        plain += rest;
        while let Some(at) = plain.find("/tool_") {
            plain.replace_range(at + 1..at + 32, "$TOOL");
        }
        if let Some(end) = plain.find(" bytes truncated") {
            let digits = plain[..end].bytes().rev().take_while(u8::is_ascii_digit);
            let start = end - digits.count();
            plain.replace_range(start..end, "some");
        }
        serde_json::from_str(&plain.replace("$ROOT/output/$TOOL", "$OUTPUT/$TOOL")).unwrap()
    }

    fn tree(&self) -> BTreeMap<String, String> {
        let mut found = BTreeMap::new();
        self.collect(&self.0, &mut found);
        found
    }

    fn collect(&self, folder: &Path, found: &mut BTreeMap<String, String>) {
        for entry in fs::read_dir(folder).unwrap().map(Result::unwrap) {
            let path = entry.path();
            let kind = entry.file_type().unwrap();
            let name = path
                .strip_prefix(&self.0)
                .unwrap()
                .to_str()
                .unwrap()
                .to_owned();
            if kind.is_dir() && name != "output" {
                self.collect(&path, found);
            } else if kind.is_file() {
                let text = String::from_utf8_lossy(&fs::read(&path).unwrap()).into_owned();
                found.insert(name, text);
            }
        }
    }
}

#[derive(Default)]
struct Log {
    asks: Vec<Value>,
    events: Vec<Value>,
    touched: Vec<String>,
    progress: Vec<Value>,
}

struct Desk<'a> {
    root: &'a Root,
    step: &'a Step,
    log: Mutex<Log>,
}

impl Host for Desk<'_> {
    async fn ask(&self, ask: Ask) -> Result<(), Refusal> {
        let mut log = self.log.lock().unwrap();
        log.asks.push(json!({
            "permission": ask.permission,
            "patterns": ask.patterns,
            "always": ask.always,
            "metadata": ask.metadata,
        }));
        if self.step.refuse != Some(log.asks.len() - 1) {
            return Ok(());
        }
        let feedback = self.step.feedback.clone();
        Err(feedback.map_or(Refusal::Rejected, Refusal::Corrected))
    }

    async fn progress(&self, metadata: Value) {
        self.log.lock().unwrap().progress.push(metadata);
    }

    fn publish(&self, kind: &str, data: Value) {
        self.log.lock().unwrap().events.push(json!([kind, data]));
    }

    async fn format(&self, file: &str) -> bool {
        if !file.ends_with(".fmt") {
            return false;
        }
        let Ok(bytes) = fs::read(file) else {
            return false;
        };
        let text = String::from_utf8_lossy(&bytes).replacen('\u{feff}', "", 1);
        let lines: Vec<_> = text
            .split('\n')
            .map(|line| match line.strip_suffix('\r') {
                Some(line) => format!("{}\r", line.trim_end_matches([' ', '\t'])),
                None => line.trim_end_matches([' ', '\t']).to_owned(),
            })
            .collect();
        fs::write(file, format!("{}// formatted\n", lines.join("\n"))).unwrap();
        true
    }

    async fn touch(&self, file: &str) {
        self.log.lock().unwrap().touched.push(file.to_owned());
    }

    async fn diagnostics(&self) -> Map<String, Value> {
        let issues = self.root.fill(&Value::Object(self.step.issues.clone()));
        let mut found = Map::new();
        for (file, issues) in issues.as_object().unwrap() {
            let issues = issues.as_array().unwrap().iter().map(|issue| {
                let mut issue = issue.as_object().unwrap().clone();
                let line = issue.remove("line").unwrap().as_i64().unwrap();
                let range = json!({
                    "start": { "line": line, "character": line * 2 },
                    "end": { "line": line, "character": 9 },
                });
                issue.insert("range".into(), range);
                Value::Object(issue)
            });
            found.insert(file.clone(), issues.collect());
        }
        found
    }
}

async fn run(root: &Root, case: &Case, step: &Step) -> Value {
    let before = root.tree();
    let desk = Desk {
        root,
        step,
        log: Mutex::default(),
    };
    let directory = format!("{}/work/app", root.text());
    let worktree = case.worktree.replace("$ROOT", root.text());
    let folder = Folder {
        directory: &directory,
        worktree: &worktree,
    };
    let args = root.fill(&step.args);
    let result = match step.tool.as_str() {
        "write" => write::run(&desk, &folder, args).await,
        "edit" => edit::run(&desk, &folder, args).await,
        "apply_patch" => patch::run(&desk, &folder, args).await,
        other => panic!("{other}"),
    };
    let limits = Limits {
        folder: &root.0.join("output"),
        max_lines: MAX_LINES,
        max_bytes: MAX_BYTES,
        can_delegate: case.delegate,
    };
    let result = match result.and_then(|output| finish(output, &limits)) {
        Ok(output) => json!({
            "title": output.title, "metadata": output.metadata, "output": output.output,
        }),
        Err(error) => json!({ "error": error.to_string() }),
    };
    let after = root.tree();
    let names = before.keys().chain(after.keys());
    let changed: BTreeMap<_, _> = names
        .filter(|name| before.get(*name) != after.get(*name))
        .map(|name| (name, after.get(name)))
        .collect();
    let log = desk.log.into_inner().unwrap();
    root.plain(json!({
        "result": result,
        "asks": log.asks,
        "events": log.events,
        "touched": log.touched,
        "progress": log.progress,
        "changed": changed,
    }))
}

#[derive(Deserialize)]
struct Asked {
    permission: String,
    patterns: Vec<String>,
    always: Vec<String>,
    metadata: Value,
}

#[derive(Deserialize)]
struct Turn {
    ask: Option<Asked>,
    thread: Option<String>,
    config: Option<Map<String, Value>>,
    to: Option<usize>,
    reply: Option<String>,
    message: Option<String>,
}

#[derive(Deserialize)]
struct Script {
    steps: Vec<Turn>,
    results: Vec<Value>,
}

type Waiting<'a> = Pin<Box<dyn Future<Output = Result<(), Refusal>> + Send + 'a>>;

fn check_permissions(script: Script, home: &str, name: &str) {
    let events = Arc::new(Mutex::new(Vec::new()));
    let seen = events.clone();
    let permissions = Permissions::new(move |kind, data| {
        seen.lock().unwrap().push((kind.to_owned(), data));
    });
    let mut ids: Vec<String> = Vec::new();
    let mut waiting: Vec<Option<Waiting>> = Vec::new();
    for (at, (turn, expected)) in script.steps.into_iter().zip(&script.results).enumerate() {
        let mut result = Map::new();
        if let Some(ask) = turn.ask {
            let ask = Ask {
                permission: ask.permission,
                patterns: ask.patterns,
                always: ask.always,
                metadata: ask.metadata,
            };
            let caller = Caller {
                thread_id: &turn.thread.unwrap(),
                message_id: "msg_one",
                call_id: "call",
            };
            let rules = from_config(&turn.config.unwrap(), home);
            let answer = permissions.ask(ask, caller, &rules);
            waiting.push(Some(Box::pin(tokio::task::unconstrained(answer))));
        } else {
            let reply = match turn.reply.unwrap().as_str() {
                "once" => Reply::Once,
                "always" => Reply::Always,
                _ => Reply::Reject(turn.message),
            };
            let id = ids
                .get(turn.to.unwrap())
                .map_or("per_unknown", String::as_str);
            result.insert("found".into(), permissions.reply(id, reply).into());
        }
        let mut settled = Vec::new();
        for (index, slot) in waiting.iter_mut().enumerate() {
            let Some(ask) = slot else { continue };
            let mut context = Context::from_waker(Waker::noop());
            if let Poll::Ready(answer) = ask.as_mut().poll(&mut context) {
                settled.push(json!([
                    index,
                    answer.err().map(|refusal| refusal.to_string())
                ]));
                *slot = None;
            }
        }
        let published: Vec<_> = std::mem::take(&mut *events.lock().unwrap());
        for (kind, data) in &published {
            if kind == "permission.asked" {
                ids.push(data["id"].as_str().unwrap().to_owned());
            }
        }
        result.insert("events".into(), json!(published));
        result.insert("settled".into(), json!(settled));
        let pending = permissions.list();
        let pending = pending.iter().map(|request| request["id"].clone());
        result.insert("pending".into(), pending.collect());
        let text = stringify(&Value::Object(result));
        let text = ids.iter().enumerate().fold(text, |text, (index, id)| {
            text.replace(id, &format!("#{index}"))
        });
        assert_eq!(text, stringify(expected), "{name} step {at}");
    }
}

async fn check(source: &str, home: &str) -> usize {
    let mut count = 0;
    for (index, line) in source.lines().enumerate() {
        let mut entry: Map<String, Value> = serde_json::from_str(line).unwrap();
        if let Some(script) = entry.remove("permissions") {
            let script: Script = serde_json::from_value(script).unwrap();
            count += script.steps.len();
            check_permissions(script, home, &format!("line {index}"));
            continue;
        }
        let case: Case = serde_json::from_value(entry.remove("files").unwrap()).unwrap();
        let root = Root::new(&case.files);
        for (at, (step, expected)) in case.steps.iter().zip(&case.results).enumerate() {
            let result = run(&root, &case, step).await;
            assert_eq!(
                stringify(&result),
                stringify(expected),
                "line {index} step {at}"
            );
            count += 1;
        }
    }
    count
}

#[tokio::test]
async fn changes_files_and_asks_like_the_server() {
    let source = include_str!("fixtures/file-tools.jsonl");
    assert!(check(source, "/home/tester").await >= 1000);
}
