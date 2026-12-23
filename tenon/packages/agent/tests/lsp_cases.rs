#![cfg(all(target_os = "linux", target_arch = "x86_64"))]

use std::collections::BTreeMap;
use std::fs;
use std::os::unix::fs::{symlink, PermissionsExt};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use serde::Deserialize;
use serde_json::{json, Map, Value};
use tenon_agent::ids;
use tenon_agent::lsp::{Launch, Place, Servers, Toolbox, Wait, BUILT_IN};
use tenon_agent::permission::{Ask, Refusal};
use tenon_agent::process::which;
use tenon_agent::tools::{lsp, Host, ToolError};
use tenon_engine::context::instructions::File;

#[derive(Deserialize)]
struct Search {
    programs: BTreeMap<String, String>,
    files: BTreeMap<String, String>,
    installed: BTreeMap<String, String>,
    env: BTreeMap<String, String>,
    replies: BTreeMap<String, Value>,
    directory: String,
    worktree: String,
    ty: bool,
    download: bool,
    find: Vec<String>,
    results: Value,
}

#[derive(Deserialize)]
struct Step {
    write: Option<String>,
    touch: Option<String>,
    mode: Option<String>,
    args: Option<Value>,
}

#[derive(Deserialize)]
struct Talk {
    files: BTreeMap<String, String>,
    scripts: Map<String, Value>,
    worktree: String,
    #[serde(default)]
    config: Value,
    steps: Vec<Step>,
    results: Value,
}

struct Root(PathBuf);

impl Root {
    fn new() -> Self {
        let path = PathBuf::from("/tmp").join(ids::ascending("tenon-lsp"));
        fs::create_dir_all(path.join("bin")).unwrap();
        fs::create_dir_all(path.join("programs")).unwrap();
        Self(fs::canonicalize(path).unwrap())
    }

    fn text(&self) -> &str {
        self.0.to_str().unwrap()
    }

    fn put(&self, name: &str, text: &str) {
        let file = self.0.join(name);
        fs::create_dir_all(file.parent().unwrap()).unwrap();
        fs::write(&file, text).unwrap();
        fs::set_permissions(file, fs::Permissions::from_mode(0o755)).unwrap();
    }
}

impl Drop for Root {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.0);
    }
}

struct Tools {
    root: String,
    replies: BTreeMap<String, Value>,
    asked: Mutex<Vec<String>>,
}

impl Toolbox for Tools {
    async fn npm(&self, package: &str, binary: Option<&str>) -> Option<String> {
        let asked = format!("{package} {}", binary.unwrap_or_default());
        self.asked.lock().unwrap().push(asked);
        Some(format!("{}/npm/{package}", self.root))
    }

    async fn download(&self, url: &str) -> Option<Vec<u8>> {
        let reply = self.replies.get(url)?;
        let Some(hex) = reply["hex"].as_str() else {
            return Some(reply["json"].to_string().into_bytes());
        };
        let bytes = (0..hex.len()).step_by(2);
        let bytes = bytes.map(|at| u8::from_str_radix(&hex[at..at + 2], 16).unwrap());
        Some(bytes.collect())
    }
}

#[derive(Default)]
struct Desk {
    asks: Mutex<Vec<Value>>,
}

impl Host for Desk {
    async fn ask(&self, ask: Ask) -> Result<(), Refusal> {
        self.asks.lock().unwrap().push(json!({
            "permission": ask.permission,
            "patterns": ask.patterns,
            "always": ask.always,
            "metadata": ask.metadata,
        }));
        Ok(())
    }
    async fn progress(&self, _title: Option<String>, _metadata: Value) {}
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

fn filled<T: for<'a> Deserialize<'a>>(line: &str, root: &Root) -> T {
    let line = line.replace("$ROOT", root.text());
    let line = line.replace("$BARE", &root.text()[1..]);
    let programs = format!("{}/programs", root.text());
    serde_json::from_str(&line.replace("$PROGRAMS", &programs)).unwrap()
}

async fn check_search(line: &str, index: usize) {
    let before = std::env::var("PATH").unwrap();
    let root = Root::new();
    let case: Search = filled(line, &root);
    for (name, text) in &case.files {
        root.put(name, text);
    }
    for (name, text) in &case.programs {
        root.put(&format!("bin/{name}"), text);
    }
    for (name, text) in &case.installed {
        root.put(&format!("programs/{name}"), text);
    }
    for name in ["tar", "unzip", "gzip", "xz", "mkdir", "chmod"] {
        let tool = which(name, Path::new("/")).unwrap();
        symlink(tool, root.0.join("bin").join(name)).unwrap();
    }
    std::env::set_var("PATH", root.0.join("bin"));
    std::env::remove_var("VIRTUAL_ENV");
    for (name, value) in &case.env {
        std::env::set_var(name, value);
    }
    let place = Place {
        directory: case.directory,
        worktree: case.worktree,
        programs: format!("{}/programs", root.text()),
        home: format!("{}/home", root.text()),
        can_download: case.download,
        uses_ty: case.ty,
    };
    let tools = |replies| Tools {
        root: root.text().to_owned(),
        replies,
        asked: Mutex::default(),
    };
    let toolbox = tools(case.replies);
    let none = tools(BTreeMap::new());
    let servers = Servers::new(&json!(true), place.clone(), none, || ());
    let mut started = Vec::new();
    let mut results = Vec::new();
    for file in &case.find {
        let roots = servers.roots(file);
        let mut plans = Vec::new();
        for (id, folder) in &roots {
            if started.contains(id) {
                continue;
            }
            started.push(id.clone());
            let launch = Launch {
                root: folder,
                folder: place.folder(),
                programs: &place.programs,
                home: &place.home,
                can_download: place.can_download,
                toolbox: &toolbox,
            };
            let server = BUILT_IN.iter().find(|server| server.id == id).unwrap();
            let Some(mut plan) = launch.plan(server.start).await else {
                plans.push(Value::Null);
                continue;
            };
            if let Some(data) = plan.args.iter().position(|arg| arg == "-data") {
                fs::remove_dir_all(&plan.args[data + 1]).unwrap();
                plan.args[data + 1] = "$DATA".into();
            }
            if plan.program.ends_with("/bin/node") {
                plan.program = "node".into();
            }
            plans.push(json!([plan.program, plan.args, plan.settings]));
        }
        results.push(json!([roots, plans]));
    }
    std::env::set_var("PATH", before);
    let log = fs::read_to_string(root.0.join("log")).unwrap_or_default();
    let expected = case.results["find"].as_array().unwrap();
    for (at, (found, expected)) in results.iter().zip(expected).enumerate() {
        assert_eq!(found, expected, "line {index}, {}", case.find[at]);
    }
    let asked = json!(*toolbox.asked.lock().unwrap());
    assert_eq!(asked, case.results["asked"], "line {index}");
    let log: Vec<_> = log.split('\n').collect();
    assert_eq!(json!(log), case.results["log"], "line {index}");
}

fn fake_server() -> PathBuf {
    let own = std::env::current_exe().unwrap();
    let target = own.parent().unwrap().parent().unwrap();
    let server = target.join("examples/scripted-lsp-server");
    assert!(server.exists(), "run cargo build --examples first");
    server
}

fn lines_of(file: PathBuf) -> Vec<Value> {
    let text = fs::read_to_string(file).unwrap_or_default();
    let lines = text.lines().map(|line| serde_json::from_str(line).unwrap());
    lines.collect()
}

async fn check_talk(line: &str, index: usize) {
    let root = Root::new();
    let case: Talk = filled(line, &root);
    symlink(fake_server(), root.0.join("bin/fake")).unwrap();
    for (name, text) in &case.files {
        root.put(&format!("work/app/{name}"), text);
    }
    for name in ["outside.ts", "work/up.ts"] {
        root.put(name, "x\n");
    }
    for (name, script) in &case.scripts {
        root.put(&format!("scripts/{name}.json"), &script.to_string());
    }
    let place = Place {
        directory: format!("{}/work/app", root.text()),
        worktree: case.worktree,
        programs: format!("{}/programs", root.text()),
        home: format!("{}/home", root.text()),
        can_download: false,
        uses_ty: false,
    };
    let updates = Arc::new(AtomicUsize::new(0));
    let count = updates.clone();
    let tools = Tools {
        root: root.text().to_owned(),
        replies: BTreeMap::new(),
        asked: Mutex::default(),
    };
    let servers = Servers::new(&case.config, place.clone(), tools, move || {
        count.fetch_add(1, Ordering::Relaxed);
    });
    for (at, step) in case.steps.iter().enumerate() {
        let desk = Desk::default();
        let mut result = Value::Null;
        if let Some(name) = &step.write {
            let file = Path::new(&place.directory).join(name);
            fs::write(file, format!("{at}\n\nnew")).unwrap();
        }
        if let Some(file) = &step.touch {
            let wait = step.mode.as_deref().map(|mode| match mode {
                "full" => Wait::Full,
                _ => Wait::Document,
            });
            servers.touch(file, wait).await;
            if wait.is_none() {
                tokio::time::sleep(DELIVERY).await;
            }
        }
        if let Some(args) = &step.args {
            result = match lsp::run(&desk, &servers, place.folder(), args.clone()).await {
                Ok(done) => json!({
                    "title": done.title,
                    "output": done.output,
                    "metadata": done.metadata["result"],
                }),
                Err(error) => json!({ "error": error.to_string() }),
            };
        }
        let is_settled = step.mode.is_some() || step.args.is_some();
        let diagnostics = is_settled.then(|| {
            let mut found: Vec<_> = servers.diagnostics().into_iter().collect();
            found.sort_by(|(left, _), (right, _)| left.encode_utf16().cmp(right.encode_utf16()));
            found
        });
        let status = servers.status().into_iter();
        let status: Vec<_> = status.map(|status| (status.id, status.root)).collect();
        let found = json!({
            "result": result,
            "asks": *desk.asks.lock().unwrap(),
            "diagnostics": diagnostics,
            "status": status,
            "updates": updates.load(Ordering::Relaxed),
        });
        let expected = &case.results["steps"][at];
        assert_eq!(&found, expected, "line {index}, step {at}");
    }
    tokio::time::sleep(DELIVERY).await;
    let logs = case.scripts.keys();
    for (at, name) in logs.enumerate() {
        let log = sorted(lines_of(root.0.join(format!("log-{name}"))));
        assert_eq!(log, case.results["log"][at], "line {index}, {name}");
    }
}

fn sorted(log: Vec<Value>) -> Value {
    let (sent, replies): (Vec<_>, Vec<_>) =
        log.into_iter().partition(|line| line["method"].is_string());
    json!([sent, replies])
}

const TOGETHER: usize = 8;
const DELIVERY: Duration = Duration::from_millis(150);

fn run(work: impl std::future::Future<Output = ()>) {
    let runtime = tokio::runtime::Builder::new_current_thread()
        .enable_all()
        .build()
        .unwrap();
    runtime.block_on(work);
}

fn check(source: &str) {
    let lines = source.lines().enumerate();
    let (searches, talks): (Vec<_>, Vec<_>) =
        lines.partition(|(_, line)| line.starts_with("{\"kind\":\"search\""));
    assert!(!searches.is_empty() && !talks.is_empty());
    for (index, line) in searches {
        run(check_search(line, index));
    }
    let mut failed = 0;
    for talks in talks.chunks(TOGETHER) {
        std::thread::scope(|scope| {
            let start = |(index, line): &(usize, &str)| {
                let (index, line) = (*index, line.to_string());
                scope.spawn(move || run(check_talk(&line, index)))
            };
            let running: Vec<_> = talks.iter().map(start).collect();
            let results = running.into_iter().map(|running| running.join());
            failed += results.filter(Result::is_err).count();
        });
    }
    assert_eq!(failed, 0);
}

#[test]
fn finds_starts_and_asks_the_same_servers() {
    check(include_str!("fixtures/lsp-cases.jsonl"));
}
