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
use tenon_agent::question::Dismissed;
use tenon_agent::tools::paths::Folder;
use tenon_agent::tools::truncate::{finish, Limits, MAX_BYTES, MAX_LINES};
use tenon_agent::tools::{edit, glob, grep, patch, question, read, todo, write, Host, ToolError};
use tenon_engine::context::instructions::File;
use tenon_engine::json::stringify;

#[derive(Deserialize)]
struct Step {
    tool: String,
    args: Value,
    refuse: Option<usize>,
    feedback: Option<String>,
    issues: Map<String, Value>,
    #[serde(default)]
    nearby: Vec<Value>,
    answers: Option<Vec<Vec<String>>>,
}

#[derive(Deserialize)]
struct Case {
    worktree: String,
    delegate: bool,
    files: BTreeMap<String, Value>,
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
    fn new(files: &BTreeMap<String, Value>) -> Self {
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
        for (file, contents) in files {
            let bytes = match contents["hex"].as_str() {
                Some(hex) => (0..hex.len())
                    .step_by(2)
                    .map(|at| u8::from_str_radix(&hex[at..at + 2], 16).unwrap())
                    .collect(),
                None => root.fill(contents).as_str().unwrap().as_bytes().to_vec(),
            };
            let file = root.0.join(file);
            fs::create_dir_all(file.parent().unwrap()).unwrap();
            fs::write(file, bytes).unwrap();
        }
        fs::create_dir(root.0.join("work/many")).unwrap();
        for index in 0..120 {
            fs::write(root.0.join(format!("work/many/{index}.md")), "").unwrap();
        }
        root
    }

    fn text(&self) -> &str {
        self.0.to_str().unwrap()
    }

    fn fill(&self, value: &Value) -> Value {
        let lines: Vec<_> = (1..=2500).map(|line| format!("line {line}")).collect();
        let text = value.to_string().replace("$ROOT", self.text());
        let text = text.replace("$LONG", &"x".repeat(60_000));
        serde_json::from_str(&text.replace("$LINES", &lines.join("\\n"))).unwrap()
    }

    fn plain(&self, value: Value) -> Value {
        match value {
            Value::String(text) => self.plain_text(&text).into(),
            Value::Array(items) => items.into_iter().map(|item| self.plain(item)).collect(),
            Value::Object(items) => {
                let items = items
                    .into_iter()
                    .map(|(key, item)| (self.plain_text(&key), self.plain(item)));
                Value::Object(items.collect())
            }
            other => other,
        }
    }

    fn plain_text(&self, text: &str) -> String {
        let mut plain = text
            .replace(self.text(), "$ROOT")
            .replace(&self.text()[1..], "$BASE");
        while let Some(at) = plain.find("$ROOT/output/tool_") {
            plain.replace_range(at..at + 44, "$OUTPUT/$TOOL");
        }
        if let Some(end) = plain.find(" bytes truncated") {
            let digits = plain[..end].bytes().rev().take_while(u8::is_ascii_digit);
            let start = end - digits.count();
            plain.replace_range(start..end, "some");
        }
        if plain.len() <= 4000 {
            return plain;
        }
        let hash = plain.bytes().fold(2_166_136_261_u32, |sum, byte| {
            (sum ^ u32::from(byte)).wrapping_mul(16_777_619)
        });
        format!("$HASH {} {hash}", plain.len())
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
            if name == "work/many" || name == "output" {
                continue;
            }
            if kind.is_dir() {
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
    warmed: Vec<String>,
    progress: Vec<Value>,
    todos: Vec<Value>,
    questions: Vec<Value>,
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

    async fn progress(&self, _title: Option<String>, metadata: Value) {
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

    fn warm(&self, file: &str) {
        self.log.lock().unwrap().warmed.push(file.to_owned());
    }

    async fn nearby_instructions(&self, _file: &str) -> Vec<File> {
        let files = self.step.nearby.iter().map(|file| {
            let file = self.root.fill(file);
            let text = |key: &str| file[key].as_str().unwrap().to_owned();
            File {
                path: text("path"),
                content: text("content"),
            }
        });
        files.collect()
    }

    async fn save_todos(&self, todos: Value) -> Result<(), ToolError> {
        self.log.lock().unwrap().todos.push(todos);
        Ok(())
    }

    async fn shell_env(&self, _cwd: &str) -> Vec<(String, String)> {
        Vec::new()
    }

    async fn question(&self, questions: Value) -> Result<Vec<Vec<String>>, ToolError> {
        self.log.lock().unwrap().questions.push(questions);
        let answers = self.step.answers.clone();
        answers.ok_or_else(|| ToolError::Failed(Dismissed.to_string()))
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

fn ordered(tool: &str, output: &str) -> String {
    let (head, tail) = match output.split_once("\n\n(Results") {
        Some((head, tail)) => (head, Some(tail)),
        None => (output, None),
    };
    let sorted = |mut items: Vec<String>| {
        items.sort_by(|left, right| left.encode_utf16().cmp(right.encode_utf16()));
        items
    };
    match (tool, tail) {
        ("glob", Some(tail)) => format!("{} files (Results{tail}", head.split('\n').count()),
        ("glob", None) => sorted(head.split('\n').map(str::to_owned).collect()).join("\n"),
        ("grep", None) if output.starts_with("Found") => {
            let (found, rows) = head.split_once('\n').unwrap();
            let blocks = rows.replace("\n\n$ROOT/", "\0$ROOT/");
            let blocks = blocks.split('\0').map(str::to_owned).collect();
            format!("{found}\n\n{}", sorted(blocks).join("\n\n"))
        }
        _ => output.to_owned(),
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
        "read" => read::run(&desk, &folder, args).await,
        "glob" => glob::run(&desk, &folder, args).await,
        "grep" => grep::run(&desk, &folder, args).await,
        "todowrite" => todo::run(&desk, args).await,
        "question" => question::run(&desk, args).await,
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
            "title": output.title,
            "metadata": output.metadata,
            "output": ordered(&step.tool, &output.output.replace(root.text(), "$ROOT")),
            "attachments": output.attachments.iter().map(|item| {
                json!({ "type": "file", "mime": item.mime, "url": item.url })
            }).collect::<Vec<_>>(),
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
        "warmed": log.warmed,
        "progress": log.progress,
        "todos": log.todos,
        "questions": log.questions,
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
