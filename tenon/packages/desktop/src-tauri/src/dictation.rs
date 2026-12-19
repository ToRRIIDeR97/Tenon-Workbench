use crate::logging;
use futures_util::StreamExt;
use serde_json::{json, Map, Value};
use sha2::{Digest, Sha256};
use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex, OnceLock};
use std::time::{Duration, Instant};
use tauri::{Emitter, WebviewWindow};
use tokio::io::{AsyncBufReadExt, AsyncWriteExt};
use tokio::sync::{mpsc, oneshot, watch};

const READY_TIMEOUT: Duration = Duration::from_secs(20);
const LOAD_TIMEOUT: Duration = Duration::from_secs(60);
const MAX_RESTARTS: usize = 5;
const RESTART_WINDOW: Duration = Duration::from_secs(10 * 60);
const MAX_RECORDING: Duration = Duration::from_secs(30 * 60);
const TRANSCRIBE_TIMEOUT: Duration = Duration::from_secs(2 * 60);
const TRANSCRIBE_TIMEOUT_FACTOR: u32 = 10;
const FILE_TIMEOUT: Duration = Duration::from_secs(5 * 60);

pub struct Model {
    pub id: &'static str,
    pub name: &'static str,
    pub repository: &'static str,
    pub revision: &'static str,
    pub file: &'static str,
    pub size: u64,
    pub sha256: &'static str,
}

pub const MODELS: [Model; 7] = [
    Model { id: "whisper-small", name: "Whisper Small", repository: "handy-computer/whisper-small-gguf", revision: "c0214bd34be9296695486f838e0142f900803159", file: "whisper-small-Q8_0.gguf", size: 269_751_136, sha256: "9b9c8811bbcc82a7766f0fb0925614bdacb0923b2cc630daeac17108b655b860" },
    Model { id: "whisper-turbo", name: "Whisper Turbo", repository: "handy-computer/whisper-large-v3-turbo-gguf", revision: "5eaf945c7978e564bae5b28a5b1639dd93c2bfb1", file: "whisper-large-v3-turbo-Q8_0.gguf", size: 886_381_760, sha256: "b2e30cc286bc9f3aba4db9099fc7403543497c05ce7100d0d83091ddfd25a183" },
    Model { id: "parakeet-v3", name: "Parakeet V3", repository: "handy-computer/parakeet-tdt-0.6b-v3-gguf", revision: "85ac09ea12fc4b1112fa76810059364bc6adc9de", file: "parakeet-tdt-0.6b-v3-Q8_0.gguf", size: 739_508_576, sha256: "5859f77944efcd8eafa23a6350731960b2b55b2203df51f319665c807d802cc7" },
    Model { id: "parakeet-ultra", name: "Parakeet Ultra", repository: "handy-computer/parakeet-ultra-gguf", revision: "a1539be1b849ea7463b88343e5277b373d0c4ea9", file: "parakeet-ultra-Q8_0.gguf", size: 740_363_168, sha256: "007a59761e9258779f189df396b50d12b83bb5b79e66df4b955c230d2f2a0a59" },
    Model { id: "cohere-transcribe", name: "Cohere Transcribe", repository: "handy-computer/cohere-transcribe-03-2026-gguf", revision: "7353b6040bdc1be9e5a3823d99d5fe12afe88264", file: "cohere-transcribe-03-2026-Q8_0.gguf", size: 2_410_655_232, sha256: "931916663432fd895423a4291a8400221802b288967ca2d435fc5e3141c9e71e" },
    Model { id: "cohere-transcribe-2", name: "Cohere Transcribe 2", repository: "handy-computer/cohere-transcribe-2.0-gguf", revision: "c5ee570b152bafdede71a08da15a10526d889209", file: "cohere-transcribe-2.0-Q8_0.gguf", size: 2_352_361_856, sha256: "5541edf296d1c2eac72aa299d653ad750dc1161c8986e1a3df560c3f1507d9ca" },
    Model { id: "cohere-transcribe-2-nano", name: "Cohere Transcribe 2 Nano", repository: "handy-computer/cohere-transcribe-2.0-nano-gguf", revision: "e964315c3683c5c767418452ccce0819f455ac11", file: "cohere-transcribe-2.0-nano-Q8_0.gguf", size: 527_797_280, sha256: "2afb16bce03e75f2c25aefc3dbc0eaba8734a98a6ddb3bba50147d6b6fcbcd89" },
];

#[derive(Clone, Debug, PartialEq)]
pub struct Failure {
    pub code: String,
    pub message: String,
}

fn failure(code: &str, message: &str) -> Failure {
    Failure { code: code.into(), message: message.into() }
}

#[derive(Clone, Copy, PartialEq, Debug)]
enum Status {
    Idle,
    Starting,
    Recording,
    Transcribing,
}

struct Engine {
    stdin: mpsc::UnboundedSender<String>,
    kill: Mutex<Option<oneshot::Sender<()>>>,
    exited: AtomicBool,
}

impl Engine {
    fn send(&self, request: Value) {
        if !self.exited.load(Ordering::SeqCst) {
            let _ = self.stdin.send(format!("{request}\n"));
        }
    }

    fn kill(&self) {
        if let Some(kill) = self.kill.lock().expect("engine lock").take() {
            let _ = kill.send(());
        }
    }
}

type Reply = oneshot::Sender<Result<String, Failure>>;

struct Targets {
    window: Option<WebviewWindow>,
}

struct Inner {
    engine: Option<Arc<Engine>>,
    status: Status,
    start_id: Option<String>,
    recording_error: Option<Failure>,
    next_id: u64,
    crashes: Vec<Instant>,
    ready: Option<oneshot::Sender<Result<(), Failure>>>,
    pending: HashMap<String, Reply>,
    recording_started: Instant,
    limit: Option<tokio::task::JoinHandle<()>>,
    limited: Option<oneshot::Receiver<Result<String, Failure>>>,
    targets: Targets,
}

fn inner() -> &'static Mutex<Inner> {
    static INNER: OnceLock<Mutex<Inner>> = OnceLock::new();
    INNER.get_or_init(|| {
        Mutex::new(Inner {
            engine: None,
            status: Status::Idle,
            start_id: None,
            recording_error: None,
            next_id: 0,
            crashes: Vec::new(),
            ready: None,
            pending: HashMap::new(),
            recording_started: Instant::now(),
            limit: None,
            limited: None,
            targets: Targets { window: None },
        })
    })
}

fn open_lock() -> &'static tokio::sync::Mutex<()> {
    static LOCK: OnceLock<tokio::sync::Mutex<()>> = OnceLock::new();
    LOCK.get_or_init(|| tokio::sync::Mutex::new(()))
}

fn log(message: &str, extra: Value) {
    logging::write("dictation", message, extra, logging::Level::Info);
}

impl Inner {
    fn id(&mut self) -> String {
        self.next_id += 1;
        self.next_id.to_string()
    }

    fn recent_crashes(&self) -> usize {
        self.crashes.iter().filter(|at| at.elapsed() < RESTART_WINDOW).count()
    }

    fn crash(&mut self) {
        self.crashes.retain(|at| at.elapsed() < RESTART_WINDOW);
        self.crashes.push(Instant::now());
    }

    fn clear_limit(&mut self) {
        if let Some(limit) = self.limit.take() {
            limit.abort();
        }
    }

    fn emit(&self, event: &str, payload: Value) {
        if let Some(window) = &self.targets.window {
            let _ = window.emit_to(window.label(), event, payload);
        }
    }

    fn discard(&mut self, current: &Arc<Engine>, crash: bool) {
        if current.exited.swap(true, Ordering::SeqCst) {
            return;
        }
        if self.engine.as_ref().is_some_and(|engine| Arc::ptr_eq(engine, current)) {
            self.engine = None;
        }
        self.ready = None;
        if crash {
            self.crash();
        }
        log(if crash { "dictation engine timed out" } else { "dictation engine stopped" }, Value::Null);
        current.kill();
    }

    fn abandon(&mut self, current: &Arc<Engine>, error: Failure, crash: bool) {
        self.discard(current, crash);
        for (_, waiter) in self.pending.drain() {
            let _ = waiter.send(Err(error.clone()));
        }
        self.status = Status::Idle;
    }
}

fn bands(event: &Value) -> Option<Vec<f64>> {
    let values = event.get("values")?.as_array()?;
    if values.len() > 64 {
        return None;
    }
    values.iter().map(|value| value.as_f64().filter(|value| value.is_finite()).map(|value| value.clamp(0.0, 1.0))).collect()
}

fn on_event(event: Value) {
    let mut state = inner().lock().expect("dictation lock");
    let kind = event.get("type").and_then(Value::as_str).unwrap_or_default();
    match kind {
        "ready" => {
            if let Some(ready) = state.ready.take() {
                let _ = ready.send(Ok(()));
            }
        }
        "level" => {
            if let (Status::Recording, Some(rms)) = (state.status, event.get("rms").filter(|rms| rms.is_number())) {
                state.emit("dictation-level", rms.clone());
            }
        }
        "bands" => {
            if let (Status::Recording, Some(values)) = (state.status, bands(&event)) {
                state.emit("dictation-bands", json!(values));
            }
        }
        "partial" => {
            if let (Status::Recording, Some(text)) = (state.status, event.get("text").and_then(Value::as_str)) {
                state.emit("dictation-partial", json!(text));
            }
        }
        "final" => {
            let id = event.get("id").and_then(Value::as_str).unwrap_or_default();
            if let Some(waiter) = state.pending.remove(id) {
                let _ = waiter.send(Ok(event.get("text").and_then(Value::as_str).unwrap_or_default().to_string()));
            }
        }
        "error" => {
            let error = Failure {
                code: event.get("code").and_then(Value::as_str).unwrap_or_default().to_string(),
                message: event.get("message").and_then(Value::as_str).unwrap_or_default().to_string(),
            };
            let id = event.get("id").and_then(Value::as_str).map(str::to_string);
            if let Some(waiter) = id.as_ref().and_then(|id| state.pending.remove(id)) {
                let _ = waiter.send(Err(error));
                return;
            }
            log("dictation engine error", json!({ "code": error.code }));
            if id.is_some() && id == state.start_id && state.status == Status::Recording {
                state.recording_error = Some(error);
                state.status = Status::Idle;
                state.clear_limit();
                return;
            }
            if matches!(state.status, Status::Recording | Status::Starting) {
                state.recording_error = Some(error);
            }
        }
        _ => {}
    }
}

fn on_exit(current: &Arc<Engine>, code: Option<i32>) {
    let mut state = inner().lock().expect("dictation lock");
    if current.exited.swap(true, Ordering::SeqCst) {
        return;
    }
    if state.engine.as_ref().is_some_and(|engine| Arc::ptr_eq(engine, current)) {
        state.engine = None;
    }
    state.clear_limit();
    let error = failure("engine_exited", "The dictation engine stopped");
    log("dictation engine exited", json!({ "code": code }));
    if let Some(ready) = state.ready.take() {
        let _ = ready.send(Err(error.clone()));
    }
    for (_, waiter) in state.pending.drain() {
        let _ = waiter.send(Err(error.clone()));
    }
    if matches!(state.status, Status::Recording | Status::Starting) {
        state.crash();
        state.recording_error = Some(error);
    }
    state.status = Status::Idle;
}

fn spawn_engine(command: &Path) -> (Arc<Engine>, oneshot::Receiver<Result<(), Failure>>) {
    let (stdin_tx, mut stdin_rx) = mpsc::unbounded_channel::<String>();
    let (kill_tx, kill_rx) = oneshot::channel();
    let engine = Arc::new(Engine { stdin: stdin_tx, kill: Mutex::new(Some(kill_tx)), exited: AtomicBool::new(false) });
    let (ready_tx, ready_rx) = oneshot::channel();
    inner().lock().expect("dictation lock").ready = Some(ready_tx);
    let mut process = tokio::process::Command::new(command);
    process.stdin(std::process::Stdio::piped()).stdout(std::process::Stdio::piped()).stderr(std::process::Stdio::null()).kill_on_drop(true);
    crate::platform::hide_console(&mut process);
    match process.spawn() {
        Err(error) => {
            log("dictation engine failed to start", json!({ "error": error.to_string() }));
            on_exit(&engine, None);
        }
        Ok(mut child) => {
            let mut stdin = child.stdin.take();
            tokio::spawn(async move {
                while let Some(line) = stdin_rx.recv().await {
                    let Some(pipe) = stdin.as_mut() else { break };
                    if pipe.write_all(line.as_bytes()).await.is_err() {
                        stdin = None;
                    }
                }
            });
            if let Some(stdout) = child.stdout.take() {
                tokio::spawn(async move {
                    let mut lines = tokio::io::BufReader::new(stdout).lines();
                    while let Ok(Some(line)) = lines.next_line().await {
                        if let Ok(event) = serde_json::from_str::<Value>(&line) {
                            if event.get("type").is_some_and(Value::is_string) {
                                on_event(event);
                            }
                        }
                    }
                });
            }
            let current = engine.clone();
            tokio::spawn(async move {
                let mut kill_rx = kill_rx;
                let status = tokio::select! {
                    status = child.wait() => status.ok(),
                    _ = &mut kill_rx => {
                        let _ = child.kill().await;
                        child.wait().await.ok()
                    }
                };
                on_exit(&current, status.and_then(|status| status.code()));
            });
        }
    }
    (engine, ready_rx)
}

async fn load(current: &Arc<Engine>, model: &str) -> Result<(), Failure> {
    let (ready_tx, ready_rx) = oneshot::channel();
    let (reply_tx, reply_rx) = oneshot::channel();
    let request = {
        let mut state = inner().lock().expect("dictation lock");
        let request = state.id();
        state.ready = Some(ready_tx);
        state.pending.insert(request.clone(), reply_tx);
        request
    };
    current.send(json!({ "id": request, "type": "load", "model": model }));
    let settled = tokio::time::timeout(LOAD_TIMEOUT, async {
        tokio::select! {
            ready = ready_rx => ready.unwrap_or_else(|_| Err(failure("engine_exited", "The dictation engine stopped"))),
            reply = reply_rx => reply.unwrap_or_else(|_| Err(failure("engine_exited", "The dictation engine stopped"))).map(|_| ()),
        }
    })
    .await
    .unwrap_or_else(|_| Err(failure("engine_unavailable", "The dictation model did not load")));
    let mut state = inner().lock().expect("dictation lock");
    state.pending.remove(&request);
    state.ready = None;
    settled
}

async fn ensure_engine() -> Result<Arc<Engine>, Failure> {
    let _guard = open_lock().lock().await;
    if let Some(engine) = inner().lock().expect("dictation lock").engine.clone().filter(|engine| !engine.exited.load(Ordering::SeqCst)) {
        return Ok(engine);
    }
    if inner().lock().expect("dictation lock").recent_crashes() >= MAX_RESTARTS {
        return Err(failure("engine_unavailable", "The dictation engine keeps stopping"));
    }
    let (current, ready) = spawn_engine(&engine_command());
    inner().lock().expect("dictation lock").engine = Some(current.clone());
    let result: Result<(), Failure> = async {
        tokio::time::timeout(READY_TIMEOUT, ready)
            .await
            .map_err(|_| failure("engine_unavailable", "The dictation engine did not start"))?
            .unwrap_or_else(|_| Err(failure("engine_exited", "The dictation engine stopped")))?;
        if let Some(model) = if cfg!(test) { None } else { service().active_path() } {
            load(&current, &model.to_string_lossy()).await?;
        }
        Ok(())
    }
    .await;
    if let Err(error) = &result {
        if error.code == "engine_unavailable" {
            inner().lock().expect("dictation lock").discard(&current, true);
        }
    }
    result.map(|_| current)
}

async fn transcribe(current: Arc<Engine>) -> Result<String, Failure> {
    let (reply_tx, reply_rx) = oneshot::channel();
    let budget = {
        let mut state = inner().lock().expect("dictation lock");
        state.clear_limit();
        state.status = Status::Transcribing;
        let request = state.id();
        state.pending.insert(request.clone(), reply_tx);
        current.send(json!({ "id": request, "type": "stop" }));
        TRANSCRIBE_TIMEOUT + state.recording_started.elapsed() * TRANSCRIBE_TIMEOUT_FACTOR
    };
    let result = match tokio::time::timeout(budget, reply_rx).await {
        Ok(reply) => reply.unwrap_or_else(|_| Err(failure("engine_exited", "The dictation engine stopped"))),
        Err(_) => {
            let error = failure("transcribe_timeout", "The transcription took too long");
            inner().lock().expect("dictation lock").abandon(&current, error.clone(), true);
            Err(error)
        }
    };
    let mut state = inner().lock().expect("dictation lock");
    if state.status == Status::Transcribing {
        state.status = Status::Idle;
    }
    result
}

async fn transcribe_file(path: &Path) -> Result<String, Failure> {
    {
        let state = inner().lock().expect("dictation lock");
        match state.status {
            Status::Idle => {}
            Status::Transcribing => return Err(failure("transcribing", "Dictation is busy")),
            _ => return Err(failure("already_recording", "Dictation is busy")),
        }
    }
    let current = ensure_engine().await?;
    let (reply_tx, reply_rx) = oneshot::channel();
    {
        let mut state = inner().lock().expect("dictation lock");
        state.status = Status::Transcribing;
        let request = state.id();
        state.pending.insert(request.clone(), reply_tx);
        current.send(json!({ "id": request, "type": "transcribe_file", "path": path.to_string_lossy() }));
    }
    let result = match tokio::time::timeout(FILE_TIMEOUT, reply_rx).await {
        Ok(reply) => reply.unwrap_or_else(|_| Err(failure("engine_exited", "The dictation engine stopped"))),
        Err(_) => {
            let error = failure("transcribe_timeout", "The transcription took too long");
            inner().lock().expect("dictation lock").abandon(&current, error.clone(), true);
            Err(error)
        }
    };
    let mut state = inner().lock().expect("dictation lock");
    if state.status == Status::Transcribing {
        state.status = Status::Idle;
    }
    result
}

async fn start_recording(language: Option<String>) -> Result<(), Failure> {
    {
        let mut state = inner().lock().expect("dictation lock");
        if state.status != Status::Idle {
            return Err(failure("already_recording", "Dictation is already running"));
        }
        state.status = Status::Starting;
        state.recording_error = None;
        state.limited = None;
    }
    let current = match ensure_engine().await {
        Ok(current) => current,
        Err(error) => {
            inner().lock().expect("dictation lock").status = Status::Idle;
            return Err(error);
        }
    };
    let mut state = inner().lock().expect("dictation lock");
    let start = state.id();
    state.start_id = Some(start.clone());
    state.status = Status::Recording;
    state.recording_started = Instant::now();
    let mut request = json!({ "id": start, "type": "start" });
    if let Some(language) = language {
        request["language"] = json!(language);
    }
    current.send(request);
    state.limit = Some(tokio::spawn(async move {
        tokio::time::sleep(MAX_RECORDING).await;
        {
            let state = inner().lock().expect("dictation lock");
            if state.status != Status::Recording || state.recording_error.is_some() {
                return;
            }
        }
        let (tx, rx) = oneshot::channel();
        let current = current.clone();
        tokio::spawn(async move {
            let _ = tx.send(transcribe(current).await);
        });
        let mut state = inner().lock().expect("dictation lock");
        state.limited = Some(rx);
        state.emit("dictation-limit", Value::Null);
    }));
    Ok(())
}

async fn stop_recording() -> Result<String, Failure> {
    let limited = inner().lock().expect("dictation lock").limited.take();
    if let Some(limited) = limited {
        return limited.await.unwrap_or_else(|_| Err(failure("cancelled", "Dictation was cancelled")));
    }
    let current = {
        let mut state = inner().lock().expect("dictation lock");
        if let Some(error) = state.recording_error.take() {
            if let (Some(engine), Status::Recording) = (state.engine.clone(), state.status) {
                let id = state.id();
                engine.send(json!({ "id": id, "type": "cancel" }));
            }
            state.clear_limit();
            state.status = Status::Idle;
            return Err(error);
        }
        match (state.status, state.engine.clone()) {
            (Status::Recording, Some(engine)) => engine,
            _ => return Err(failure("not_recording", "Dictation is not recording")),
        }
    };
    transcribe(current).await
}

fn cancel_recording() {
    let mut state = inner().lock().expect("dictation lock");
    state.recording_error = None;
    state.limited = None;
    state.clear_limit();
    if state.status == Status::Transcribing {
        if let Some(engine) = state.engine.clone() {
            state.abandon(&engine, failure("cancelled", "Dictation was cancelled"), false);
        }
        return;
    }
    if let (Some(engine), Status::Recording | Status::Starting) = (state.engine.clone(), state.status) {
        let id = state.id();
        engine.send(json!({ "id": id, "type": "cancel" }));
    }
    state.status = Status::Idle;
}

async fn reload() -> Result<(), Failure> {
    let Some(model) = service().active_path() else { return Ok(()) };
    let current = {
        let state = inner().lock().expect("dictation lock");
        match state.engine.clone() {
            Some(engine) if !engine.exited.load(Ordering::SeqCst) && state.status == Status::Idle => engine,
            _ => return Ok(()),
        }
    };
    let result = load(&current, &model.to_string_lossy()).await;
    if let Err(error) = &result {
        if error.code == "engine_unavailable" {
            inner().lock().expect("dictation lock").discard(&current, true);
        }
    }
    result
}

pub fn dispose() {
    let mut state = inner().lock().expect("dictation lock");
    state.clear_limit();
    if let Some(engine) = state.engine.take() {
        if !engine.exited.load(Ordering::SeqCst) {
            engine.kill();
        }
    }
}

fn engine_command() -> PathBuf {
    if let Some(command) = std::env::var_os("TENON_DICTATION_ENGINE").filter(|value| !value.is_empty()) {
        return PathBuf::from(command);
    }
    let file = if cfg!(windows) { "tenon-dictation.exe" } else { "tenon-dictation" };
    if crate::identity::identity().packaged {
        return crate::app::resource_dir().join("dictation").join(file);
    }
    PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../../dictation/target/release").join(file)
}

#[derive(Clone)]
struct Custom {
    id: String,
    name: String,
    source: String,
    repository: String,
    revision: String,
    file: String,
    size: u64,
    sha256: String,
}

impl Custom {
    fn to_json(&self) -> Value {
        if self.source == "local" {
            json!({ "id": self.id, "name": self.name, "source": "local", "custom": true, "local": true, "file": self.file, "size": self.size })
        } else {
            json!({
                "id": self.id, "name": self.name, "source": "huggingface", "custom": true, "repository": self.repository,
                "revision": self.revision, "file": self.file, "size": self.size, "sha256": self.sha256,
            })
        }
    }
}

fn repository_pattern(value: &str) -> bool {
    let mut parts = value.split('/');
    let valid = |part: &str| !part.is_empty() && part.bytes().all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'.' | b'_' | b'-'));
    matches!((parts.next(), parts.next(), parts.next()), (Some(owner), Some(repo), None) if valid(owner) && valid(repo))
}

pub fn normalize_repository(input: &Value) -> Result<String, String> {
    let value = input.as_str().ok_or("A Hugging Face repository is required")?.trim();
    let prefix = regex::Regex::new(r"(?i)^https?://(www\.)?huggingface\.co/").expect("hf prefix");
    let value = prefix.replace(value, "").to_string();
    let value = value.strip_prefix('/').unwrap_or(&value).trim_end_matches('/').to_string();
    let invalid = "Enter a Hugging Face repository like owner/repo";
    if value.is_empty() || value.chars().any(|c| c == '?' || c == '#' || c.is_whitespace()) || !repository_pattern(&value) {
        return Err(invalid.into());
    }
    let (owner, repo) = value.split_once('/').expect("checked");
    if owner == "." || owner == ".." || repo == "." || repo == ".." || owner.contains("..") || repo.contains("..") {
        return Err(invalid.into());
    }
    Ok(value)
}

fn safe_gguf(value: &Value) -> Option<String> {
    let text = value.as_str()?;
    (text.encode_utf16().count() > 5 && !text.contains(['/', '\\', '\0']) && text != "." && text != ".." && text.to_lowercase().ends_with(".gguf")).then(|| text.to_string())
}

fn assert_sha(value: &Value) -> Result<String, String> {
    let text = value.as_str().map(str::trim).unwrap_or_default();
    if text.len() == 64 && text.bytes().all(|byte| byte.is_ascii_hexdigit()) {
        Ok(text.to_lowercase())
    } else {
        Err("The model file has no valid SHA-256 checksum".into())
    }
}

fn valid_revision(text: &str) -> bool {
    !text.is_empty() && text.bytes().all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'.' | b'_' | b'-'))
}

fn assert_revision(value: &Value) -> Result<String, String> {
    let text = value.as_str().map(str::trim).unwrap_or_default();
    if !valid_revision(text) || text.contains("..") {
        return Err("The model revision is invalid".into());
    }
    Ok(text.into())
}

fn assert_size(value: &Value) -> Result<u64, String> {
    let number = value.as_f64().filter(|number| number.fract() == 0.0 && *number > 0.0 && *number <= 9_007_199_254_740_991.0);
    number.map(|number| number as u64).ok_or_else(|| "The model size is invalid".into())
}

fn assert_name(value: &Value, fallback: &str) -> String {
    let name = value.as_str().map(|text| text.split_whitespace().collect::<Vec<_>>().join(" ")).unwrap_or_default();
    let chosen = if name.is_empty() { fallback.to_string() } else { name };
    String::from_utf16_lossy(&chosen.encode_utf16().take(200).collect::<Vec<_>>())
}

fn assert_id(value: &Value) -> Result<String, String> {
    let text = value.as_str().unwrap_or_default();
    let length = text.encode_utf16().count();
    if length == 0 || length > 200 || text.contains(['/', '\\']) || text.chars().any(char::is_whitespace) {
        return Err("A custom model has an invalid id".into());
    }
    Ok(text.into())
}

pub fn slugify(value: &str) -> String {
    let lowered = value.to_lowercase();
    let replaced = regex::Regex::new("[^a-z0-9]+").expect("slug").replace_all(&lowered, "-");
    replaced.trim_matches('-').to_string()
}

pub fn custom_id(seed: &str, taken: &[String]) -> String {
    let slug: String = slugify(seed).chars().take(120).collect();
    let base = format!("custom:{}", if slug.is_empty() { "model".to_string() } else { slug });
    if !taken.contains(&base) {
        return base;
    }
    (2..).map(|n| format!("{base}-{n}")).find(|candidate| !taken.contains(candidate)).expect("free id")
}

pub fn sanitize_filename(input: &str) -> Result<String, String> {
    let normalized = input.replace('\\', "/");
    let base = normalized.rsplit('/').next().unwrap_or_default().trim().to_string();
    let cleaned = regex::Regex::new("[^A-Za-z0-9._-]+").expect("file").replace_all(&base, "-").to_string();
    let cleaned = cleaned.trim_start_matches('.').to_string();
    let cleaned = regex::Regex::new("-{2,}").expect("dashes").replace_all(&cleaned, "-").to_string();
    if !cleaned.to_lowercase().ends_with(".gguf") || cleaned.len() <= 5 {
        return Err("Choose a .gguf file".into());
    }
    Ok(cleaned)
}

fn parse_custom(value: &Value) -> Result<Vec<Custom>, String> {
    let list = value.as_array().ok_or("The custom models file is invalid")?;
    let mut ids = Vec::new();
    let mut files = Vec::new();
    list.iter()
        .map(|entry| {
            if !entry.is_object() || entry.get("custom") != Some(&Value::Bool(true)) {
                return Err("A custom model entry is invalid".to_string());
            }
            let id = assert_id(&entry["id"])?;
            let file = safe_gguf(&entry["file"]).ok_or("Choose a single .gguf file")?;
            if ids.contains(&id) || files.contains(&file) {
                return Err("The custom models file has duplicates".into());
            }
            ids.push(id.clone());
            files.push(file.clone());
            let size = assert_size(&entry["size"])?;
            let stem = file[..file.len() - 5].to_string();
            let name = assert_name(&entry["name"], &stem);
            let source = entry.get("source").and_then(Value::as_str);
            if source == Some("local") || (source.is_none() && entry.get("local") == Some(&Value::Bool(true))) {
                return Ok(Custom { id, name, source: "local".into(), repository: String::new(), revision: String::new(), file, size, sha256: String::new() });
            }
            if source != Some("huggingface") {
                return Err("A custom model entry has an unknown source".into());
            }
            Ok(Custom {
                id,
                name,
                source: "huggingface".into(),
                repository: normalize_repository(&entry["repository"])?,
                revision: assert_revision(&entry["revision"])?,
                file,
                size,
                sha256: assert_sha(&entry["sha256"])?,
            })
        })
        .collect()
}

pub fn parse_lookup(value: &Value, repository: &Value) -> Result<Value, String> {
    let repository = normalize_repository(repository)?;
    let record = value.as_object().ok_or("Hugging Face did not return model information")?;
    let revision = record.get("sha").and_then(Value::as_str).filter(|sha| valid_revision(sha)).unwrap_or("main");
    let mut files: Vec<(String, u64, String)> = record
        .get("siblings")
        .and_then(Value::as_array)
        .into_iter()
        .flatten()
        .filter_map(|sibling| {
            let file = safe_gguf(sibling.get("rfilename")?)?;
            let lfs = sibling.get("lfs").filter(|lfs| lfs.is_object());
            let sha = lfs.and_then(|lfs| lfs.get("sha256")).or_else(|| sibling.get("sha256"))?.as_str()?;
            let size = lfs.and_then(|lfs| lfs.get("size")).or_else(|| sibling.get("size"))?;
            let sha = assert_sha(&json!(sha)).ok()?;
            let size = assert_size(size).ok()?;
            Some((file, size, sha))
        })
        .collect();
    files.sort_by(|a, b| a.0.to_lowercase().cmp(&b.0.to_lowercase()).then(a.0.cmp(&b.0)));
    Ok(json!({
        "repository": repository,
        "revision": revision,
        "files": files.into_iter().map(|(file, size, sha256)| json!({ "file": file, "size": size, "sha256": sha256 })).collect::<Vec<_>>(),
    }))
}

struct Service {
    folder: PathBuf,
    settings_file: PathBuf,
    custom_file: PathBuf,
    state: Mutex<(Option<String>, Vec<Custom>)>,
    downloads: Mutex<HashMap<String, (watch::Sender<bool>, Arc<tokio::sync::Mutex<Option<Result<Value, String>>>>)>>,
}

fn service() -> &'static Service {
    static SERVICE: OnceLock<Service> = OnceLock::new();
    SERVICE.get_or_init(|| {
        let root = crate::identity::paths().user_data.join("dictation");
        let folder = root.join("models");
        let custom_file = folder.join("custom-models.json");
        let customs = match std::fs::read_to_string(&custom_file) {
            Ok(text) => serde_json::from_str::<Value>(&text).map_err(|error| error.to_string()).and_then(|value| parse_custom(&value)).unwrap_or_else(|error| {
                log("custom models file could not be read", json!({ "error": error }));
                Vec::new()
            }),
            Err(_) => Vec::new(),
        };
        let settings_file = root.join("settings.json");
        let saved = std::fs::read_to_string(&settings_file).ok().and_then(|text| serde_json::from_str::<Value>(&text).ok()).and_then(|value| value.get("active").and_then(Value::as_str).map(str::to_string));
        let service = Service { folder, settings_file, custom_file, state: Mutex::new((None, customs)), downloads: Mutex::new(HashMap::new()) };
        let active = saved.filter(|id| service.find(id).is_some());
        service.state.lock().expect("dictation state").0 = active;
        service
    })
}

enum Found {
    Builtin(&'static Model),
    Custom(Custom),
}

impl Found {
    fn file(&self) -> String {
        match self {
            Found::Builtin(model) => model.file.into(),
            Found::Custom(model) => model.file.clone(),
        }
    }
}

impl Service {
    fn find(&self, id: &str) -> Option<Found> {
        if let Some(model) = MODELS.iter().find(|model| model.id == id) {
            return Some(Found::Builtin(model));
        }
        self.state.lock().expect("dictation state").1.iter().find(|model| model.id == id).cloned().map(Found::Custom)
    }

    fn model_path(&self, id: &str) -> PathBuf {
        self.folder.join(self.find(id).map(|found| found.file()).unwrap_or_else(|| format!("{id}.gguf")))
    }

    fn active(&self) -> Option<String> {
        self.state.lock().expect("dictation state").0.clone()
    }

    fn active_path(&self) -> Option<PathBuf> {
        self.active().map(|id| self.model_path(&id)).filter(|path| path.exists())
    }

    fn persist_active(&self) -> Result<(), String> {
        std::fs::create_dir_all(self.settings_file.parent().expect("settings parent")).map_err(|error| error.to_string())?;
        let active = self.active();
        let body = match active {
            Some(id) => json!({ "active": id }).to_string(),
            None => "{}".into(),
        };
        std::fs::write(&self.settings_file, body).map_err(|error| error.to_string())
    }

    fn replace_custom(&self, next: Vec<Custom>) -> Result<(), String> {
        let value = Value::Array(next.iter().map(Custom::to_json).collect());
        parse_custom(&value)?;
        std::fs::create_dir_all(&self.folder).map_err(|error| error.to_string())?;
        let temporary = PathBuf::from(format!("{}.tmp-{}-{}", self.custom_file.display(), std::process::id(), chrono::Utc::now().timestamp_millis()));
        let written = std::fs::write(&temporary, format!("{}\n", serde_json::to_string_pretty(&value).expect("custom json"))).and_then(|_| std::fs::rename(&temporary, &self.custom_file));
        if let Err(error) = written {
            let _ = std::fs::remove_file(&temporary);
            return Err(error.to_string());
        }
        self.state.lock().expect("dictation state").1 = next;
        Ok(())
    }

    fn entry_builtin(&self, model: &Model) -> Value {
        json!({ "id": model.id, "name": model.name, "size": model.size, "downloaded": self.folder.join(model.file).exists() })
    }

    fn entry_custom(&self, model: &Custom) -> Value {
        let mut out = Map::new();
        out.insert("id".into(), json!(model.id));
        out.insert("name".into(), json!(model.name));
        out.insert("size".into(), json!(model.size));
        out.insert("downloaded".into(), json!(self.folder.join(&model.file).exists()));
        out.insert("custom".into(), json!(true));
        out.insert("source".into(), json!(model.source));
        if model.source == "local" {
            out.insert("local".into(), json!(true));
        } else {
            out.insert("repository".into(), json!(model.repository));
        }
        Value::Object(out)
    }

    fn taken(&self) -> (Vec<String>, Vec<String>) {
        let state = self.state.lock().expect("dictation state");
        let ids = MODELS.iter().map(|model| model.id.to_string()).chain(state.1.iter().map(|model| model.id.clone())).collect();
        let files = MODELS.iter().map(|model| model.file.to_string()).chain(state.1.iter().map(|model| model.file.clone())).collect();
        (ids, files)
    }
}

fn engine_present() -> bool {
    engine_command().exists()
}

fn error_reply(error: Failure) -> Value {
    let mut out = json!({ "code": error.code });
    if error.code == "permission_denied" {
        if let Some(help) = permission_help() {
            out["help"] = help;
        }
    }
    json!({ "error": out })
}

fn permission_help() -> Option<Value> {
    if cfg!(target_os = "macos") {
        return Some(json!({ "key": "dictation.permission.macos", "url": "x-apple.systempreferences:com.apple.preference.security?Privacy_Microphone" }));
    }
    if cfg!(windows) {
        return Some(json!({ "key": "dictation.permission.windows", "url": "ms-settings:privacy-microphone" }));
    }
    None
}

pub fn language_code(value: &Value) -> Option<String> {
    let code = value.as_str()?.trim().to_lowercase();
    ((2..=3).contains(&code.len()) && code.bytes().all(|byte| byte.is_ascii_lowercase())).then_some(code)
}

pub fn wav_bytes(samples: &[f32], rate: u32) -> Vec<u8> {
    let data = (samples.len() * 2) as u32;
    let mut out = Vec::with_capacity(44 + data as usize);
    out.extend_from_slice(b"RIFF");
    out.extend_from_slice(&(36 + data).to_le_bytes());
    out.extend_from_slice(b"WAVEfmt ");
    out.extend_from_slice(&16u32.to_le_bytes());
    out.extend_from_slice(&1u16.to_le_bytes());
    out.extend_from_slice(&1u16.to_le_bytes());
    out.extend_from_slice(&rate.to_le_bytes());
    out.extend_from_slice(&(rate * 2).to_le_bytes());
    out.extend_from_slice(&2u16.to_le_bytes());
    out.extend_from_slice(&16u16.to_le_bytes());
    out.extend_from_slice(b"data");
    out.extend_from_slice(&data.to_le_bytes());
    for sample in samples {
        let clamped = if sample.is_finite() { sample.clamp(-1.0, 1.0) } else { 0.0 };
        out.extend_from_slice(&((clamped * 32767.0).round() as i16).to_le_bytes());
    }
    out
}

pub async fn transcribe_samples(bytes: &[u8]) -> Value {
    if bytes.len() % 4 != 0 || bytes.len() / 4 > 30 * 60 * 16_000 {
        return json!({ "error": { "code": "bad_request" } });
    }
    if !engine_present() {
        return json!({ "error": { "code": "engine_unavailable" } });
    }
    if service().active_path().is_none() {
        return json!({ "error": { "code": "no_model" } });
    }
    let samples: Vec<f32> = bytes.chunks_exact(4).map(|chunk| f32::from_le_bytes([chunk[0], chunk[1], chunk[2], chunk[3]])).collect();
    let file = std::env::temp_dir().join(format!("tenon-attachment-{}-{}.wav", std::process::id(), chrono::Utc::now().timestamp_millis()));
    if std::fs::write(&file, wav_bytes(&samples, 16_000)).is_err() {
        return json!({ "error": { "code": "engine_unavailable" } });
    }
    let result = transcribe_file(&file).await;
    let _ = std::fs::remove_file(&file);
    match result {
        Ok(text) => json!({ "text": text }),
        Err(error) => error_reply(error),
    }
}

pub async fn warm() {
    if !engine_present() || service().active_path().is_none() {
        return;
    }
    if inner().lock().expect("dictation lock").status != Status::Idle {
        return;
    }
    if let Err(error) = ensure_engine().await {
        log("warm failed", json!({ "code": error.code }));
    }
}

async fn set_active(id: &Value) -> Result<Value, String> {
    let id = id.as_str().filter(|id| service().find(id).is_some()).ok_or("Unknown dictation model")?;
    service().state.lock().expect("dictation state").0 = Some(id.to_string());
    service().persist_active()?;
    if let Err(error) = reload().await {
        log("model reload failed", json!({ "code": error.code }));
    }
    tokio::spawn(warm());
    Ok(Value::Null)
}

fn import_local(source: &str) -> Result<Value, String> {
    let source = source.trim();
    if source.is_empty() {
        return Err("Choose a .gguf file to import".into());
    }
    let info = std::fs::metadata(source).map_err(|_| "The selected file could not be read".to_string())?;
    if !info.is_file() || info.len() == 0 {
        return Err("Choose a .gguf file to import".into());
    }
    let wanted = sanitize_filename(source)?;
    let service = service();
    std::fs::create_dir_all(&service.folder).map_err(|error| error.to_string())?;
    let (ids, files) = service.taken();
    let lowered: Vec<String> = files.iter().map(|file| file.to_lowercase()).collect();
    let stem = wanted[..wanted.len() - 5].to_string();
    let mut file = (1..)
        .map(|n| if n == 1 { wanted.clone() } else { format!("{stem}-{n}.gguf") })
        .find(|candidate| !lowered.contains(&candidate.to_lowercase()) && !service.folder.join(candidate).exists())
        .expect("free name");
    let same = |left: &Path, right: &Path| {
        let (left, right) = (std::path::absolute(left).unwrap_or(left.to_path_buf()), std::path::absolute(right).unwrap_or(right.to_path_buf()));
        if cfg!(windows) {
            left.to_string_lossy().to_lowercase() == right.to_string_lossy().to_lowercase()
        } else {
            left == right
        }
    };
    if same(&service.folder.join(&wanted), Path::new(source)) {
        file = wanted.clone();
    }
    let destination = service.folder.join(&file);
    if !same(&destination, Path::new(source)) {
        if let Err(error) = std::fs::copy(source, &destination) {
            let _ = std::fs::remove_file(&destination);
            return Err(error.to_string());
        }
    }
    let stem = file[..file.len() - 5].to_string();
    let model = Custom {
        id: custom_id(&format!("local-{stem}"), &ids),
        name: assert_name(&Value::Null, &stem),
        source: "local".into(),
        repository: String::new(),
        revision: String::new(),
        file,
        size: info.len(),
        sha256: String::new(),
    };
    let mut next = service.state.lock().expect("dictation state").1.clone();
    next.push(model.clone());
    service.replace_custom(next)?;
    Ok(service.entry_custom(&model))
}

fn add_custom(input: &Value) -> Result<Value, String> {
    if !input.is_object() {
        return Err("Invalid custom model".into());
    }
    let service = service();
    let (ids, files) = service.taken();
    let repository = normalize_repository(&input["repository"])?;
    let file = safe_gguf(&input["file"]).ok_or("Choose a single .gguf file")?;
    if files.contains(&file) {
        return Err("That model file is already added".into());
    }
    let fallback = repository.split('/').nth(1).unwrap_or(&repository).to_string();
    let model = Custom {
        id: custom_id(&format!("{repository}-{}", &file[..file.len() - 5]), &ids),
        name: assert_name(&input["name"], &fallback),
        source: "huggingface".into(),
        repository,
        revision: assert_revision(&input["revision"])?,
        file,
        size: assert_size(&input["size"])?,
        sha256: assert_sha(&input["sha256"])?,
    };
    let mut next = service.state.lock().expect("dictation state").1.clone();
    next.push(model.clone());
    service.replace_custom(next)?;
    Ok(service.entry_custom(&model))
}

async fn lookup_hf(input: &Value) -> Result<Value, String> {
    let repository = normalize_repository(input)?;
    let response = crate::oauth::http().get(format!("https://huggingface.co/api/models/{repository}?blobs=true")).send().await.map_err(|error| error.to_string())?;
    if !response.status().is_success() {
        return Err(format!("Hugging Face lookup failed ({})", response.status().as_u16()));
    }
    let value: Value = response.json().await.map_err(|_| "Hugging Face did not return model information".to_string())?;
    parse_lookup(&value, &json!(repository))
}

struct Download {
    repository: String,
    revision: String,
    file: String,
    size: u64,
    sha256: String,
}

async fn transfer(model: &Download, target: &Path, cancel: &mut watch::Receiver<bool>, progress: &(dyn Fn(u64) + Send + Sync)) -> Result<(), (String, String)> {
    let server = |message: String| ("server".to_string(), message);
    let io = |error: std::io::Error| {
        let disk = error.kind() == std::io::ErrorKind::StorageFull;
        (if disk { "disk_space" } else { "network" }.to_string(), "The model download did not finish".to_string())
    };
    let partial = PathBuf::from(format!("{}.part", target.display()));
    tokio::fs::create_dir_all(partial.parent().expect("model folder")).await.map_err(io)?;
    let mut have = tokio::fs::metadata(&partial).await.map(|info| info.len()).unwrap_or(0);
    if have >= model.size {
        let _ = tokio::fs::remove_file(&partial).await;
        have = 0;
    }
    let url = format!("https://huggingface.co/{}/resolve/{}/{}", model.repository, model.revision, model.file);
    let mut request = crate::oauth::http().get(url);
    if have > 0 {
        request = request.header("Range", format!("bytes={have}-"));
    }
    let response = request.send().await.map_err(|_| ("network".to_string(), "The model download did not finish".to_string()))?;
    let status = response.status().as_u16();
    let ranged = status == 206;
    let range_ok = response.headers().get("content-range").and_then(|value| value.to_str().ok()).is_some_and(|value| value.starts_with(&format!("bytes {have}-")));
    if status == 416 || (ranged && !range_ok) {
        let _ = tokio::fs::remove_file(&partial).await;
        return Err(server(format!("Model download could not resume ({status})")));
    }
    if !response.status().is_success() {
        return Err(server(format!("Model download failed ({status})")));
    }
    if !ranged {
        have = 0;
    }
    let mut hash = Sha256::new();
    if have > 0 {
        let existing = tokio::fs::read(&partial).await.map_err(io)?;
        hash.update(&existing);
    }
    let mut out = tokio::fs::OpenOptions::new().create(true).write(true).append(have > 0).truncate(have == 0).open(&partial).await.map_err(io)?;
    let mut received = have;
    let mut reported = have;
    progress(received);
    let mut body = response.bytes_stream();
    loop {
        let chunk = tokio::select! {
            chunk = body.next() => chunk,
            _ = cancel.changed() => return Err(("cancelled".into(), String::new())),
        };
        let Some(chunk) = chunk else { break };
        let chunk = chunk.map_err(|_| ("network".to_string(), "The model download did not finish".to_string()))?;
        hash.update(&chunk);
        out.write_all(&chunk).await.map_err(io)?;
        received += chunk.len() as u64;
        if received - reported >= 1_000_000 || received >= model.size {
            reported = received;
            progress(received);
        }
    }
    out.flush().await.map_err(io)?;
    drop(out);
    let size = tokio::fs::metadata(&partial).await.map_err(io)?.len();
    if size < model.size {
        return Err(("network".into(), "The model download ended early".into()));
    }
    if size != model.size || hex::encode(hash.finalize()) != model.sha256 {
        let _ = tokio::fs::remove_file(&partial).await;
        return Err(("checksum".into(), "The downloaded model did not match its checksum".into()));
    }
    tokio::fs::rename(&partial, target).await.map_err(io)
}

async fn download(window: WebviewWindow, id: &Value) -> Result<Value, String> {
    let id = id.as_str().ok_or("Unknown dictation model")?.to_string();
    let service = service();
    let model = match service.find(&id).ok_or("Unknown dictation model")? {
        Found::Custom(custom) if custom.source == "local" => return Ok(json!({})),
        Found::Custom(custom) => Download { repository: custom.repository, revision: custom.revision, file: custom.file, size: custom.size, sha256: custom.sha256 },
        Found::Builtin(model) => Download { repository: model.repository.into(), revision: model.revision.into(), file: model.file.into(), size: model.size, sha256: model.sha256.into() },
    };
    let slot = {
        let mut downloads = service.downloads.lock().expect("downloads lock");
        if let Some((_, slot)) = downloads.get(&id) {
            Some(slot.clone())
        } else {
            None
        }
    };
    if let Some(slot) = slot {
        let result = slot.lock().await.clone();
        return result.unwrap_or_else(|| Ok(json!({})));
    }
    let (cancel_tx, mut cancel_rx) = watch::channel(false);
    let slot = Arc::new(tokio::sync::Mutex::new(None));
    let mut guard = slot.clone().lock_owned().await;
    service.downloads.lock().expect("downloads lock").insert(id.clone(), (cancel_tx, slot));
    let target = service.model_path(&id);
    let (progress_id, total) = (id.clone(), model.size);
    let progress = move |received: u64| {
        let _ = window.emit_to(window.label(), "dictation-download-progress", json!({ "id": progress_id, "received": received, "total": total }));
    };
    let outcome = transfer(&model, &target, &mut cancel_rx, &progress).await;
    service.downloads.lock().expect("downloads lock").remove(&id);
    let result = match outcome {
        Ok(()) => {
            if service.active_path().is_none() {
                set_active(&json!(id)).await?;
            }
            Ok(json!({}))
        }
        Err((code, _)) if code == "cancelled" || *cancel_rx.borrow() => {
            let partial = PathBuf::from(format!("{}.part", target.display()));
            let _ = tokio::fs::remove_file(partial).await;
            Ok(json!({ "error": "cancelled" }))
        }
        Err((code, _)) => Ok(json!({ "error": code })),
    };
    *guard = Some(result.clone());
    result
}

fn cancel_download(id: &Value) -> Result<Value, String> {
    let id = id.as_str().filter(|id| service().find(id).is_some()).ok_or("Unknown dictation model")?;
    if let Some((cancel, _)) = service().downloads.lock().expect("downloads lock").get(id) {
        let _ = cancel.send(true);
    }
    Ok(Value::Null)
}

fn remove(id: &Value) -> Result<Value, String> {
    let id = id.as_str().ok_or("Unknown dictation model")?;
    let service = service();
    let found = service.find(id).ok_or("Unknown dictation model")?;
    let _ = cancel_download(&json!(id));
    let target = service.folder.join(found.file());
    if let Found::Custom(_) = found {
        let next = service.state.lock().expect("dictation state").1.iter().filter(|model| model.id != id).cloned().collect();
        service.replace_custom(next)?;
    }
    match std::fs::remove_file(&target) {
        Err(error) if error.kind() != std::io::ErrorKind::NotFound => return Err(error.to_string()),
        _ => {}
    }
    if service.active().as_deref() == Some(id) {
        service.state.lock().expect("dictation state").0 = None;
        if let Err(error) = service.persist_active() {
            log("dictation settings could not be saved", json!({ "error": error }));
        }
    }
    Ok(Value::Null)
}

fn models() -> Value {
    let service = service();
    let customs = service.state.lock().expect("dictation state").1.clone();
    let models: Vec<Value> = MODELS.iter().map(|model| service.entry_builtin(model)).chain(customs.iter().map(|model| service.entry_custom(model))).collect();
    let mut out = json!({ "folder": service.folder.to_string_lossy(), "models": models });
    if let Some(active) = service.active().filter(|id| service.find(id).is_some()) {
        out["active"] = json!(active);
    }
    out
}

pub async fn handle(window: &WebviewWindow, channel: &str, args: &[Value]) -> Option<Result<Value, String>> {
    let first = args.first().cloned().unwrap_or(Value::Null);
    Some(match channel {
        "dictation-start" => {
            if !engine_present() {
                return Some(Ok(json!({ "error": { "code": "engine_unavailable" } })));
            }
            if service().active_path().is_none() {
                return Some(Ok(json!({ "error": { "code": "no_model" } })));
            }
            let status = inner().lock().expect("dictation lock").status;
            if status == Status::Transcribing {
                return Some(Ok(json!({ "error": { "code": "transcribing" } })));
            }
            if status != Status::Idle {
                return Some(Ok(json!({ "error": { "code": "already_recording" } })));
            }
            inner().lock().expect("dictation lock").targets.window = Some(window.clone());
            let language = language_code(first.get("language").unwrap_or(&Value::Null));
            Ok(match start_recording(language).await {
                Ok(()) => json!({}),
                Err(error) => error_reply(error),
            })
        }
        "dictation-stop" => {
            inner().lock().expect("dictation lock").targets.window = None;
            Ok(match stop_recording().await {
                Ok(text) => json!({ "text": text }),
                Err(error) => error_reply(error),
            })
        }
        "dictation-cancel" => {
            inner().lock().expect("dictation lock").targets.window = None;
            cancel_recording();
            Ok(Value::Null)
        }
        "dictation-warm" => {
            warm().await;
            Ok(Value::Null)
        }
        "dictation-models" => Ok(models()),
        "dictation-lookup-hf" => lookup_hf(&first).await,
        "dictation-add-custom" => add_custom(&first),
        "dictation-import-local" => match first.as_str().filter(|path| !path.trim().is_empty()) {
            Some(path) => import_local(path),
            None => {
                let filters = Some(("GGUF".to_string(), vec!["gguf".to_string()]));
                match crate::ipc::pick_files(window, Some(crate::translations::t("desktop.dialog.chooseFile")), None, false, filters).await {
                    Ok(Some(paths)) if !paths.is_empty() => import_local(&paths[0]),
                    Ok(_) => Ok(Value::Null),
                    Err(error) => Err(error),
                }
            }
        },
        "dictation-set-active" => set_active(&first).await,
        "dictation-remove" => remove(&first),
        "dictation-download" => download(window.clone(), &first).await,
        "dictation-cancel-download" => cancel_download(&first),
        "dictation-open-permission-settings" => {
            if let Some(help) = permission_help() {
                let _ = crate::platform::open_url(help["url"].as_str().unwrap_or_default());
            }
            Ok(Value::Null)
        }
        _ => return None,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn supervises_a_recording_round_trip() {
        let dir = std::env::temp_dir().join(format!("tenon-dictation-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&dir).unwrap();
        let script = dir.join("engine.sh");
        std::fs::write(&script, "#!/bin/sh\necho '{\"type\":\"ready\"}'\nwhile read line; do\n  id=$(echo \"$line\" | sed 's/.*\"id\":\"\\([0-9]*\\)\".*/\\1/')\n  case \"$line\" in *'\"stop\"'*) echo \"{\\\"type\\\":\\\"final\\\",\\\"id\\\":\\\"$id\\\",\\\"text\\\":\\\"hello\\\"}\";; esac\ndone\n").unwrap();
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            std::fs::set_permissions(&script, std::fs::Permissions::from_mode(0o755)).unwrap();
        }
        std::env::set_var("TENON_DICTATION_ENGINE", &script);
        start_recording(Some("en".into())).await.unwrap();
        assert_eq!(start_recording(None).await.unwrap_err().code, "already_recording");
        assert_eq!(stop_recording().await.unwrap(), "hello");
        assert_eq!(stop_recording().await.unwrap_err().code, "not_recording");
        dispose();
        let _ = std::fs::remove_dir_all(dir);
    }

    #[test]
    fn clamps_bands() {
        assert_eq!(bands(&json!({ "type": "bands", "values": [-1, 0.5, 2] })), Some(vec![0.0, 0.5, 1.0]));
        assert_eq!(bands(&json!({ "type": "bands", "values": ["x"] })), None);
    }

    #[test]
    fn writes_wav_headers() {
        let bytes = wav_bytes(&[0.0, 1.0, -2.0], 16_000);
        assert_eq!(&bytes[0..4], b"RIFF");
        assert_eq!(bytes.len(), 44 + 6);
        assert_eq!(i16::from_le_bytes([bytes[46], bytes[47]]), 32767);
        assert_eq!(i16::from_le_bytes([bytes[48], bytes[49]]), -32767);
    }

    #[test]
    fn validates_custom_models() {
        assert_eq!(normalize_repository(&json!("https://huggingface.co/owner/repo/")).unwrap(), "owner/repo");
        assert!(normalize_repository(&json!("owner/../x")).is_err());
        assert_eq!(custom_id("Owner/Repo-Model", &["custom:owner-repo-model".into()]), "custom:owner-repo-model-2");
        assert_eq!(sanitize_filename("C:\\models\\My Model!!.gguf").unwrap(), "My-Model-.gguf");
        assert_eq!(language_code(&json!(" EN ")).as_deref(), Some("en"));
        assert_eq!(language_code(&json!("english")), None);
    }

    #[test]
    fn parses_hf_lookups() {
        let value = json!({ "sha": "abc", "siblings": [
            { "rfilename": "b.gguf", "lfs": { "sha256": "A".repeat(64), "size": 10 } },
            { "rfilename": "readme.md" },
            { "rfilename": "a.gguf", "sha256": "b".repeat(64), "size": 5 },
        ] });
        let parsed = parse_lookup(&value, &json!("o/r")).unwrap();
        assert_eq!(parsed["revision"], "abc");
        assert_eq!(parsed["files"][0]["file"], "a.gguf");
        assert_eq!(parsed["files"][1]["sha256"], "a".repeat(64));
    }
}
