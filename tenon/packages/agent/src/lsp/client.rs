use std::collections::{HashMap, HashSet};
use std::future::Future;
use std::path::Path;
use std::sync::{Arc, Mutex, MutexGuard, PoisonError};
use std::time::Duration;

use reqwest::Url;
use serde_json::{json, Map, Value};
use tokio::io::{AsyncRead, AsyncWrite};
use tokio::sync::{oneshot, watch};
use tokio::task::JoinSet;
use tokio::time::{sleep_until, timeout, timeout_at, Instant};

use super::language::language;
use crate::process::Running;
use crate::rpc::{Connection, Framing, Handler, RpcError};
use crate::tools::files;
use crate::tools::paths::{from_directory, system_path};

const DEBOUNCE: Duration = Duration::from_millis(150);
const DOCUMENT_WAIT: Duration = Duration::from_secs(5);
const FULL_WAIT: Duration = Duration::from_secs(10);
const REQUEST_WAIT: Duration = Duration::from_secs(3);
const INITIALIZE_WAIT: Duration = Duration::from_secs(45);
const CREATED: u8 = 1;
const CHANGED: u8 = 2;
const INCREMENTAL: u64 = 2;
const DIAGNOSTIC: &str = "textDocument/diagnostic";
const SEEDED_SERVER: &str = "typescript";

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Wait {
    Document,
    Full,
}

#[derive(Clone, Copy)]
struct Published {
    at: Instant,
    version: Option<f64>,
}

#[derive(Default)]
struct State {
    pushed: Map<String, Value>,
    pulled: Map<String, Value>,
    published: HashMap<String, Published>,
    pushes: HashMap<String, u64>,
    registrations: Map<String, Value>,
    registered: u64,
}

struct Shared {
    server: String,
    root: String,
    settings: Option<Value>,
    state: Mutex<State>,
    changes: watch::Sender<()>,
}

struct Document {
    version: u64,
    text: String,
}

pub struct Client {
    pub server: String,
    pub root: String,
    directory: String,
    connection: Arc<Connection>,
    shared: Arc<Shared>,
    documents: Mutex<HashMap<String, Document>>,
    is_incremental: bool,
    is_pulled: bool,
    server_process: Option<Running>,
}

pub struct Setup<'a> {
    pub server: &'a str,
    pub root: &'a str,
    pub directory: &'a str,
    pub process: Option<u32>,
    pub settings: Option<Value>,
}

#[derive(Clone, Default)]
struct Report {
    handled: bool,
    matched: bool,
    files: Map<String, Value>,
}

const ESCAPED: [(char, &str); 4] = [('[', "%5B"), (']', "%5D"), ('|', "%7C"), ('~', "%7E")];

pub fn url_of(path: &str) -> String {
    let Ok(url) = Url::from_file_path(path) else {
        return path.to_owned();
    };
    let escape = |url: String, (found, escaped)| url.replace::<char>(found, escaped);
    ESCAPED.into_iter().fold(url.into(), escape)
}

pub fn path_of(url: &str) -> Option<String> {
    if !url.starts_with("file://") {
        return None;
    }
    let path = Url::parse(url).ok()?.to_file_path().ok()?;
    Some(system_path(&path.to_string_lossy()))
}

fn items_of(value: Value) -> Vec<Value> {
    match value {
        Value::Array(items) => items,
        _ => Vec::new(),
    }
}

fn append(files: &mut Map<String, Value>, file: &str, items: Vec<Value>) {
    let known = files
        .entry(file)
        .or_insert_with(|| Value::Array(Vec::new()));
    if let Value::Array(known) = known {
        known.extend(items);
    }
}

fn distinct(items: Vec<Value>) -> Vec<Value> {
    let mut seen = HashSet::new();
    let fields = ["code", "severity", "message", "source", "range"];
    let key = |item: &Value| {
        let fields = fields.map(|name| item.get(name).map(Value::to_string));
        format!("{fields:?}")
    };
    items
        .into_iter()
        .filter(|item| seen.insert(key(item)))
        .collect()
}

fn setting(settings: Option<&Value>, section: Option<&str>) -> Value {
    let mut found = settings.unwrap_or(&Value::Null);
    if let Some(section) = section.filter(|section| !section.is_empty()) {
        for key in section.split('.') {
            found = found
                .as_object()
                .and_then(|found| found.get(key))
                .unwrap_or(&Value::Null);
        }
    }
    found.clone()
}

fn folders(root: &str) -> Value {
    json!([{ "name": "workspace", "uri": url_of(root) }])
}

fn end_of(text: &str) -> Value {
    let text = text.replace("\r\n", "\n").replace('\r', "\n");
    let last = text.rsplit('\n').next().unwrap_or_default();
    json!({ "line": text.matches('\n').count(), "character": last.encode_utf16().count() })
}

fn is_workspace_wide(registration: &Value) -> bool {
    registration["registerOptions"]["workspaceDiagnostics"] == true
}

impl Shared {
    fn state(&self) -> MutexGuard<'_, State> {
        self.state.lock().unwrap_or_else(PoisonError::into_inner)
    }

    fn publish(&self, params: &mut Value) {
        let Some(file) = params["uri"].as_str().and_then(path_of) else {
            return;
        };
        let published = Published {
            at: Instant::now(),
            version: params["version"].as_f64(),
        };
        let mut state = self.state();
        state.published.insert(file.clone(), published);
        let is_seed = self.server == SEEDED_SERVER && !state.pushed.contains_key(&file);
        if !is_seed {
            *state.pushes.entry(file.clone()).or_default() += 1;
        }
        state.pushed.insert(file, params["diagnostics"].take());
        drop(state);
        if !is_seed {
            self.changes.send_replace(());
        }
    }

    fn register(&self, registrations: Value, is_added: bool) {
        let mut registrations = items_of(registrations);
        registrations.retain(|registration| registration["method"] == DIAGNOSTIC);
        if registrations.is_empty() {
            return;
        }
        let mut state = self.state();
        for registration in registrations {
            let id = registration["id"].as_str().unwrap_or_default().to_owned();
            if is_added {
                state.registrations.insert(id, registration);
            } else {
                state.registrations.shift_remove(&id);
            }
        }
        state.registered += 1;
        drop(state);
        self.changes.send_replace(());
    }

    fn merge(&self, file: &str, reports: &[Report]) -> (bool, bool) {
        let handled = reports.iter().any(|report| report.handled);
        let matched = reports.iter().any(|report| report.matched);
        if !handled {
            return (false, false);
        }
        let mut merged = Map::new();
        for report in reports {
            for (target, items) in &report.files {
                append(&mut merged, target, items_of(items.clone()));
            }
        }
        if matched {
            append(&mut merged, file, Vec::new());
        }
        let mut state = self.state();
        for (target, items) in merged {
            let items = distinct(items_of(items));
            state.pulled.insert(target, items.into());
        }
        (handled, matched)
    }

    fn identifiers(&self, is_wide: bool) -> (bool, Vec<Option<String>>) {
        let state = self.state();
        let found = state.registrations.values();
        let found: Vec<_> = found
            .filter(|registration| is_workspace_wide(registration) == is_wide)
            .collect();
        let mut names = vec![None];
        for registration in &found {
            let name = registration["registerOptions"]["identifier"].as_str();
            let name = name.map(str::to_owned);
            if !names.contains(&name) {
                names.push(name);
            }
        }
        (!found.is_empty(), names)
    }
}

impl Handler for Shared {
    fn notified(&self, method: &str, mut params: Value) {
        if method == "textDocument/publishDiagnostics" {
            self.publish(&mut params);
        }
    }

    fn requested(&self, method: &str, mut params: Value) -> Option<Value> {
        match method {
            "window/workDoneProgress/create" | "workspace/diagnostic/refresh" => {}
            "workspace/configuration" => {
                let items = items_of(params["items"].take());
                let found = items
                    .iter()
                    .map(|item| setting(self.settings.as_ref(), item["section"].as_str()));
                return Some(found.collect());
            }
            "client/registerCapability" => self.register(params["registrations"].take(), true),
            "client/unregisterCapability" => {
                self.register(params["unregisterations"].take(), false);
            }
            "workspace/workspaceFolders" => return Some(folders(&self.root)),
            _ => return None,
        }
        Some(Value::Null)
    }

    fn closed(&self) {
        self.changes.send_replace(());
    }
}

fn with_identifier(identifier: Option<String>, rest: Value) -> Value {
    let mut params = Map::new();
    if let Some(identifier) = identifier.filter(|name| !name.is_empty()) {
        params.insert("identifier".into(), identifier.into());
    }
    if let Value::Object(rest) = rest {
        params.extend(rest);
    }
    Value::Object(params)
}

async fn document_report(
    connection: Arc<Connection>,
    file: String,
    identifier: Option<String>,
) -> Report {
    let document = json!({ "textDocument": { "uri": url_of(&file) } });
    let params = with_identifier(identifier, document);
    let answer = timeout(REQUEST_WAIT, connection.request(DIAGNOSTIC, params)).await;
    let Ok(Ok(mut answer)) = answer else {
        return Report::default();
    };
    let mut report = Report::default();
    if let Value::Array(items) = answer["items"].take() {
        append(&mut report.files, &file, items);
        report.handled = true;
        report.matched = true;
    }
    let related = match answer["relatedDocuments"].take() {
        Value::Object(related) => related,
        _ => Map::new(),
    };
    for (url, mut related) in related {
        let (Some(target), Value::Array(items)) = (path_of(&url), related["items"].take()) else {
            continue;
        };
        report.handled = true;
        report.matched |= target == file;
        append(&mut report.files, &target, items);
    }
    report
}

async fn workspace_report(
    connection: Arc<Connection>,
    file: String,
    identifier: Option<String>,
) -> Report {
    let params = with_identifier(identifier, json!({ "previousResultIds": [] }));
    let request = connection.request("workspace/diagnostic", params);
    let Ok(Ok(mut answer @ Value::Object(_))) = timeout(REQUEST_WAIT, request).await else {
        return Report::default();
    };
    let mut report = Report {
        handled: true,
        ..Report::default()
    };
    for mut item in items_of(answer["items"].take()) {
        let target = item["uri"].as_str().and_then(path_of);
        let (Some(target), Value::Array(items)) = (target, item["items"].take()) else {
            continue;
        };
        report.matched |= target == file;
        append(&mut report.files, &target, items);
    }
    report
}

impl Client {
    pub async fn start(
        input: impl AsyncRead + Send + Unpin + 'static,
        output: impl AsyncWrite + Send + Unpin + 'static,
        setup: Setup<'_>,
    ) -> Result<Self, RpcError> {
        let shared = Arc::new(Shared {
            server: setup.server.to_owned(),
            root: setup.root.to_owned(),
            settings: setup.settings.clone(),
            state: Mutex::default(),
            changes: watch::Sender::new(()),
        });
        let connection = Connection::start(input, output, Framing::Headers, shared.clone());
        let options = setup.settings.clone().unwrap_or_else(|| json!({}));
        let params = json!({
            "rootUri": url_of(setup.root),
            "processId": setup.process,
            "workspaceFolders": folders(setup.root),
            "initializationOptions": options,
            "capabilities": {
                "window": { "workDoneProgress": true },
                "workspace": {
                    "configuration": true,
                    "didChangeWatchedFiles": { "dynamicRegistration": true },
                    "diagnostics": { "refreshSupport": false },
                },
                "textDocument": {
                    "synchronization": { "didOpen": true, "didChange": true },
                    "diagnostic": { "dynamicRegistration": true, "relatedDocumentSupport": true },
                    "publishDiagnostics": { "versionSupport": false },
                },
            },
        });
        let answer = timeout(INITIALIZE_WAIT, connection.request("initialize", params)).await;
        let capabilities = answer.unwrap_or(Err(RpcError::Closed))?["capabilities"].take();
        let sync = &capabilities["textDocumentSync"];
        let sync = sync.as_u64().or_else(|| sync["change"].as_u64());
        connection.notify("initialized", json!({}))?;
        if let Some(settings) = setup.settings {
            let params = json!({ "settings": settings });
            connection.notify("workspace/didChangeConfiguration", params)?;
        }
        let provider = &capabilities["diagnosticProvider"];
        Ok(Self {
            server: setup.server.to_owned(),
            root: setup.root.to_owned(),
            directory: setup.directory.to_owned(),
            connection: Arc::new(connection),
            shared,
            documents: Mutex::default(),
            is_incremental: sync == Some(INCREMENTAL),
            is_pulled: provider.is_object() || provider == true,
            server_process: None,
        })
    }

    pub fn running(mut self, running: Running) -> Self {
        self.server_process = Some(running);
        self
    }

    fn full(&self, file: &str) -> String {
        system_path(&from_directory(&self.directory, file))
    }

    pub fn is_open(&self) -> bool {
        self.connection.is_open()
    }

    pub async fn request(&self, method: &str, params: Value) -> Result<Value, RpcError> {
        self.connection.request(method, params).await
    }

    pub fn notify(&self, method: &str, params: Value) -> Result<(), RpcError> {
        self.connection.notify(method, params)
    }

    fn watched(&self, url: &str, kind: u8) -> Result<(), RpcError> {
        let params = json!({ "changes": [{ "uri": url, "type": kind }] });
        self.notify("workspace/didChangeWatchedFiles", params)
    }

    pub fn open(&self, file: &str) -> Result<u64, Box<dyn std::error::Error + Send + Sync>> {
        let file = self.full(file);
        let text = String::from_utf8_lossy(&files::read_bytes(&file)?).into_owned();
        let url = url_of(&file);
        let mut documents = self
            .documents
            .lock()
            .unwrap_or_else(PoisonError::into_inner);
        if let Some(document) = documents.get_mut(&file) {
            self.watched(&url, CHANGED)?;
            let change = if self.is_incremental {
                let start = json!({ "line": 0, "character": 0 });
                let range = json!({ "start": start, "end": end_of(&document.text) });
                json!({ "range": range, "text": text })
            } else {
                json!({ "text": text })
            };
            document.version += 1;
            document.text = text;
            let version = document.version;
            let params = json!({
                "textDocument": { "uri": url, "version": version },
                "contentChanges": [change],
            });
            self.notify("textDocument/didChange", params)?;
            return Ok(version);
        }
        self.watched(&url, CREATED)?;
        {
            let mut state = self.shared.state();
            state.pushed.shift_remove(&file);
            state.pulled.shift_remove(&file);
        }
        let extension = Path::new(&file).extension().unwrap_or_default();
        let language = language(&format!(".{}", extension.to_string_lossy()));
        let document = json!({ "uri": url, "languageId": language, "version": 0, "text": text });
        self.notify("textDocument/didOpen", json!({ "textDocument": document }))?;
        documents.insert(file, Document { version: 0, text });
        Ok(0)
    }

    pub fn diagnostics(&self) -> Map<String, Value> {
        let state = self.shared.state();
        let mut found = Map::new();
        for (file, items) in state.pushed.iter().chain(&state.pulled) {
            append(&mut found, file, items_of(items.clone()));
        }
        for items in found.values_mut() {
            *items = distinct(items_of(items.take())).into();
        }
        found
    }

    async fn pull(&self, file: &str, wait: Wait) -> (bool, bool) {
        let (is_registered, documents) = self.shared.identifiers(false);
        let (is_wide, workspaces) = self.shared.identifiers(true);
        let mut requests = JoinSet::new();
        if self.is_pulled || is_registered {
            for name in documents {
                requests.spawn(document_report(self.connection.clone(), file.into(), name));
            }
        }
        if wait == Wait::Full && is_wide {
            for name in workspaces {
                requests.spawn(workspace_report(self.connection.clone(), file.into(), name));
            }
        }
        if requests.is_empty() {
            return (false, false);
        }
        let (shared, file) = (self.shared.clone(), file.to_owned());
        let (early, found) = oneshot::channel();
        tokio::spawn(async move {
            let mut early = Some(early);
            let mut reports = Vec::new();
            let mut merged = (false, false);
            while let Some(report) = requests.join_next().await {
                reports.push(report.unwrap_or_default());
                merged = shared.merge(&file, &reports);
                let is_enough = reports.iter().any(|report| {
                    let items = report.files.get(&file).and_then(Value::as_array);
                    items.is_some_and(|items| !items.is_empty())
                });
                if wait == Wait::Document && is_enough {
                    if let Some(early) = early.take() {
                        let _ = early.send(merged);
                    }
                }
            }
            if let Some(early) = early {
                let _ = early.send(merged);
            }
        });
        found.await.unwrap_or_default()
    }

    async fn fresh_push(&self, file: &str, version: u64, after: Instant, until: Instant) -> bool {
        let mut changes = self.shared.changes.subscribe();
        let mut seen = None;
        let mut ready_at = None;
        loop {
            let (count, published) = {
                let state = self.shared.state();
                let count = state.pushes.get(file).copied().unwrap_or_default();
                (count, state.published.get(file).copied())
            };
            if seen != Some(count) {
                seen = Some(count);
                let is_same = |found: Option<f64>| found == Some(version as f64);
                let fresh = published.filter(|published| {
                    is_same(published.version)
                        || (published.version.is_none() && published.at >= after)
                });
                ready_at = fresh.map(|published| published.at + DEBOUNCE).or(ready_at);
            }
            let ready = async {
                match ready_at {
                    Some(at) => sleep_until(at).await,
                    None => std::future::pending().await,
                }
            };
            tokio::select! {
                () = ready => return true,
                () = sleep_until(until) => return false,
                changed = changes.changed() => if changed.is_err() {
                    return false;
                },
            }
        }
    }

    async fn new_registration(&self, known: u64) {
        let mut changes = self.shared.changes.subscribe();
        while self.shared.state().registered == known {
            if !self.is_open() || changes.changed().await.is_err() {
                return std::future::pending().await;
            }
        }
    }

    pub async fn wait(&self, file: &str, version: u64, wait: Wait, after: Instant) {
        let file = self.full(file);
        let limit = match wait {
            Wait::Document => DOCUMENT_WAIT,
            Wait::Full => FULL_WAIT,
        };
        let until = after + limit;
        let pushed = self.fresh_push(&file, version, after, Instant::now() + limit);
        tokio::pin!(pushed);
        let mut is_pushed = false;
        while Instant::now() < until {
            let known = self.shared.state().registered;
            let (handled, matched) =
                alongside(self.pull(&file, wait), pushed.as_mut(), &mut is_pushed).await;
            if matched || (handled && wait == Wait::Full) || is_pushed {
                return;
            }
            let changed = timeout_at(until, self.new_registration(known));
            tokio::select! {
                _ = &mut pushed => return,
                changed = changed => if changed.is_err() {
                    return;
                },
            }
        }
    }
}

async fn alongside<T>(
    work: impl Future<Output = T>,
    mut other: impl Future<Output = bool> + Unpin,
    is_done: &mut bool,
) -> T {
    tokio::pin!(work);
    loop {
        tokio::select! {
            found = &mut work => return found,
            _ = &mut other, if !*is_done => *is_done = true,
        }
    }
}
