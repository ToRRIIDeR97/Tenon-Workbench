use crate::translations::{t, tp};
use serde_json::{json, Map, Value};
use std::collections::{HashMap, HashSet};
use std::sync::{LazyLock, Mutex};
use std::time::Duration;
use tauri::{AppHandle, WebviewWindow};
use tokio::sync::watch;

const COMMAND_TIMEOUT: Duration = Duration::from_millis(20_000);
const INSTALL_TIMEOUT: Duration = Duration::from_millis(15 * 60_000);
const HEALTH_TIMEOUT_MS: u64 = 30_000;
const RECENT_LINES: usize = 12;

pub enum Failure {
    Aborted,
    Message(String),
}

impl From<String> for Failure {
    fn from(message: String) -> Self {
        Failure::Message(message)
    }
}

pub struct Output {
    pub code: Option<i32>,
    pub stdout: String,
    pub stderr: String,
}

pub fn wsl_args(args: &[&str], distro: Option<&str>, user: Option<&str>) -> Vec<String> {
    let mut out = Vec::new();
    if let Some(distro) = distro {
        out.extend(["-d".to_string(), distro.to_string()]);
    }
    if let Some(user) = user {
        out.extend(["--user".to_string(), user.to_string()]);
    }
    out.push("--".into());
    out.extend(args.iter().map(|arg| arg.to_string()));
    out
}

pub fn valid_distro(value: &str) -> bool {
    static PATTERN: LazyLock<regex::Regex> = LazyLock::new(|| regex::Regex::new(r"^[A-Za-z0-9][A-Za-z0-9._-]*$").expect("regex"));
    PATTERN.is_match(value)
}

fn require_distro(value: &Value) -> Result<String, Failure> {
    value.as_str().filter(|value| valid_distro(value)).map(str::to_string).ok_or_else(|| Failure::Message("Invalid distro".into()))
}

fn require_string(name: &str, value: &Value) -> Result<String, Failure> {
    value.as_str().filter(|value| !value.is_empty()).map(str::to_string).ok_or_else(|| Failure::Message(format!("Invalid {name}")))
}

pub fn terminal_args(distro: Option<&str>) -> Vec<String> {
    let mut args: Vec<String> = ["/c", "start", "", "wsl.exe"].iter().map(|arg| arg.to_string()).collect();
    if let Some(distro) = distro {
        args.extend(["-d".to_string(), distro.to_string()]);
    }
    args
}

pub fn shell_escape(value: &str) -> String {
    format!("'{}'", value.replace('\'', "'\"'\"'"))
}

pub fn summarize(value: &str) -> String {
    value.lines().map(str::trim).filter(|line| !line.is_empty()).collect::<Vec<_>>().join("\n")
}

fn first_line(value: &str) -> Option<String> {
    value.lines().map(str::trim).find(|line| !line.is_empty()).map(str::to_string)
}

pub fn decode_output(bytes: &[u8]) -> String {
    let utf16 = if bytes.len() >= 2 && bytes[0] == 0xff && bytes[1] == 0xfe {
        true
    } else {
        let pairs = bytes.len() / 2;
        if pairs < 2 {
            false
        } else {
            let odd = (0..pairs).filter(|index| bytes[index * 2 + 1] == 0).count();
            let even = (0..pairs).filter(|index| bytes[index * 2] == 0).count();
            odd >= pairs.div_ceil(3) && even * 2 <= odd
        }
    };
    if !utf16 {
        return String::from_utf8_lossy(bytes).into_owned();
    }
    let start = if bytes.starts_with(&[0xff, 0xfe]) { 2 } else { 0 };
    let units: Vec<u16> = bytes[start..].chunks_exact(2).map(|pair| u16::from_le_bytes([pair[0], pair[1]])).collect();
    String::from_utf16_lossy(&units)
}

pub fn parse_installed(output: &str) -> Vec<Value> {
    static LINE: LazyLock<regex::Regex> = LazyLock::new(|| regex::Regex::new(r"^\s*(\*)?\s*(.*?)\s{2,}\S+\s+(\d+)\s*$").expect("regex"));
    output
        .lines()
        .filter(|line| !line.trim().is_empty())
        .filter_map(|line| {
            let captures = LINE.captures(line)?;
            let name = captures.get(2)?.as_str();
            if name.is_empty() || name.eq_ignore_ascii_case("name") {
                return None;
            }
            let version = captures.get(3).and_then(|version| version.as_str().parse::<i64>().ok());
            Some(json!({ "name": name.trim(), "version": version, "isDefault": captures.get(1).is_some() }))
        })
        .collect()
}

pub fn parse_online(output: &str) -> Vec<Value> {
    static LINE: LazyLock<regex::Regex> = LazyLock::new(|| regex::Regex::new(r"^([A-Za-z0-9._-]+)\s{2,}(.+)$").expect("regex"));
    output
        .lines()
        .filter_map(|line| {
            let captures = LINE.captures(line.trim())?;
            let name = captures.get(1)?.as_str();
            if name.eq_ignore_ascii_case("name") {
                return None;
            }
            Some(json!({ "name": name, "label": captures.get(2)?.as_str().trim() }))
        })
        .collect()
}

pub fn opencode_check(distro: &str, resolved: Option<&str>, version: Option<&str>, expected: &str) -> Value {
    match (resolved, version) {
        (None, _) => json!({ "distro": distro, "resolvedPath": null, "version": null, "expectedVersion": expected, "matchesDesktop": null, "error": t("desktop.wsl.error.opencodeMissing") }),
        (Some(path), None) => json!({ "distro": distro, "resolvedPath": path, "version": null, "expectedVersion": expected, "matchesDesktop": null, "error": t("desktop.wsl.error.opencodeCannotRun") }),
        (Some(path), Some(version)) => json!({ "distro": distro, "resolvedPath": path, "version": version, "expectedVersion": expected, "matchesDesktop": version == expected, "error": null }),
    }
}

fn system32(command: &str) -> String {
    let root = std::env::var("SystemRoot").or_else(|_| std::env::var("windir"));
    match root {
        Ok(root) => {
            let resolved = std::path::Path::new(&root).join("System32").join(command);
            if resolved.exists() { resolved.to_string_lossy().into_owned() } else { command.to_string() }
        }
        Err(_) => command.to_string(),
    }
}

fn wsl_executable() -> String {
    system32("wsl.exe")
}

fn hidden(command: &mut tokio::process::Command) {
    #[cfg(windows)]
    command.creation_flags(0x0800_0000);
    #[cfg(not(windows))]
    let _ = command;
}

async fn run_command(program: &str, args: &[String], cancel: Option<watch::Receiver<bool>>, timeout: Duration) -> Result<Output, Failure> {
    let mut command = tokio::process::Command::new(program);
    command.args(args).stdin(std::process::Stdio::null()).stdout(std::process::Stdio::piped()).stderr(std::process::Stdio::piped()).kill_on_drop(true);
    hidden(&mut command);
    let child = command.spawn().map_err(|error| Failure::Message(error.to_string()))?;
    let cancelled = async move {
        match cancel {
            Some(mut cancel) => {
                let _ = cancel.wait_for(|value| *value).await;
            }
            None => std::future::pending::<()>().await,
        }
    };
    tokio::select! {
        output = child.wait_with_output() => {
            let output = output.map_err(|error| Failure::Message(error.to_string()))?;
            Ok(Output { code: output.status.code(), stdout: decode_output(&output.stdout), stderr: decode_output(&output.stderr) })
        }
        _ = tokio::time::sleep(timeout) => Err(Failure::Message(tp("desktop.wsl.error.commandTimeout", &[("command", program.to_string()), ("args", args.join(" ")), ("timeout", timeout.as_millis().to_string())]))),
        _ = cancelled => Err(Failure::Aborted),
    }
}

async fn run_wsl(args: Vec<String>, cancel: Option<watch::Receiver<bool>>) -> Result<Output, Failure> {
    run_command(&wsl_executable(), &args, cancel, COMMAND_TIMEOUT).await
}

async fn run_sh(script: &str, distro: &str, cancel: Option<watch::Receiver<bool>>) -> Result<Output, Failure> {
    run_wsl(wsl_args(&["sh", "-lc", script], Some(distro), None), cancel).await
}

fn failed(error: Failure) -> Output {
    Output { code: Some(1), stdout: String::new(), stderr: match error { Failure::Message(message) => message, Failure::Aborted => "Aborted".into() } }
}

async fn probe_runtime(cancel: Option<watch::Receiver<bool>>) -> Value {
    let version = run_wsl(vec!["--version".into()], cancel).await.unwrap_or_else(failed);
    if version.code != Some(0) {
        let summary = summarize(if version.stderr.is_empty() { &version.stdout } else { &version.stderr });
        return json!({ "available": false, "version": null, "error": if summary.is_empty() { t("desktop.wsl.error.unavailable") } else { summary } });
    }
    json!({ "available": true, "version": first_line(&version.stdout), "error": null })
}

fn failure_text(output: &Output, fallback: String) -> String {
    let summary = summarize(if output.stderr.is_empty() { &output.stdout } else { &output.stderr });
    if summary.is_empty() { fallback } else { summary }
}

async fn list(flag: &str, cancel: Option<watch::Receiver<bool>>) -> Result<String, Failure> {
    let output = run_wsl(vec!["--list".into(), flag.into()], cancel).await?;
    if output.code != Some(0) {
        let key = if flag == "--verbose" { "desktop.wsl.error.listInstalled" } else { "desktop.wsl.error.listOnline" };
        return Err(Failure::Message(failure_text(&output, t(key))));
    }
    Ok(output.stdout)
}

async fn distro_lists(cancel: Option<watch::Receiver<bool>>) -> Result<(Vec<Value>, Vec<Value>), Failure> {
    let (installed, online) = tokio::join!(list("--verbose", cancel.clone()), list("--online", cancel));
    Ok((parse_installed(&installed?), parse_online(&online?)))
}

async fn probe_distro(name: &str, cancel: Option<watch::Receiver<bool>>) -> Value {
    let executable = run_wsl(wsl_args(&["/bin/true"], Some(name), None), cancel.clone()).await.unwrap_or_else(failed);
    if executable.code != Some(0) {
        return json!({ "name": name, "canExecute": false, "hasBash": false, "hasCurl": false, "error": failure_text(&executable, t("desktop.wsl.error.executeDistro")) });
    }
    let (bash, curl) = tokio::join!(
        run_sh("command -v bash >/dev/null && printf yes || printf no", name, cancel.clone()),
        run_sh("command -v curl >/dev/null && printf yes || printf no", name, cancel)
    );
    let yes = |output: Result<Output, Failure>| output.is_ok_and(|output| output.code == Some(0) && summarize(&output.stdout) == "yes");
    json!({ "name": name, "canExecute": true, "hasBash": yes(bash), "hasCurl": yes(curl), "error": null })
}

async fn resolve_opencode(distro: &str) -> Option<String> {
    let output = run_sh(r#"if [ -x "$HOME/.opencode/bin/opencode" ]; then printf "%s\n" "$HOME/.opencode/bin/opencode"; fi"#, distro, None).await.ok()?;
    first_line(&output.stdout)
}

async fn command_version(command: &str, distro: &str) -> Option<String> {
    let output = run_sh(&format!("{} --version 2>/dev/null || true", shell_escape(command)), distro, None).await.ok()?;
    first_line(&output.stdout)
}

async fn check_opencode(distro: &str) -> Value {
    let resolved = resolve_opencode(distro).await;
    let version = match &resolved {
        Some(path) => command_version(path, distro).await,
        None => None,
    };
    opencode_check(distro, resolved.as_deref(), version.as_deref(), env!("CARGO_PKG_VERSION"))
}

struct Sidecar {
    stop: Option<tokio::sync::oneshot::Sender<()>>,
    port: u16,
    distro: String,
}

impl Sidecar {
    fn halt(mut self) {
        if let Some(stop) = self.stop.take() {
            let _ = stop.send(());
        }
        let pattern = format!("serve --hostname 127.0.0.1 --port {}$", self.port);
        let distro = self.distro.clone();
        tauri::async_runtime::spawn(async move {
            let _ = run_wsl(wsl_args(&["pkill", "-f", &pattern], Some(&distro), None), None).await;
        });
    }
}

#[derive(Default)]
struct Controller {
    runtime: Value,
    installed: Vec<Value>,
    online: Vec<Value>,
    distro_probes: Map<String, Value>,
    opencode_checks: Map<String, Value>,
    pending_restart: bool,
    servers: Vec<(Value, Value)>,
    job: Value,
    job_cancel: Option<watch::Sender<bool>>,
    job_id: u64,
    sidecars: HashMap<String, Sidecar>,
    attempts: HashMap<String, u64>,
    subscribers: HashSet<String>,
}

fn controller() -> std::sync::MutexGuard<'static, Controller> {
    static CONTROLLER: LazyLock<Mutex<Controller>> = LazyLock::new(|| Mutex::new(Controller { runtime: Value::Null, job: Value::Null, ..Default::default() }));
    CONTROLLER.lock().expect("wsl lock")
}

fn snapshot(controller: &Controller) -> Value {
    json!({
        "runtime": controller.runtime,
        "installed": controller.installed,
        "online": controller.online,
        "distroProbes": controller.distro_probes,
        "opencodeChecks": controller.opencode_checks,
        "pendingRestart": controller.pending_restart,
        "servers": controller.servers.iter().map(|(config, runtime)| json!({ "config": config, "runtime": runtime })).collect::<Vec<_>>(),
        "job": controller.job,
    })
}

fn app() -> &'static AppHandle {
    crate::app::handle()
}

fn update(change: impl FnOnce(&mut Controller)) {
    let (subscribers, state) = {
        let mut controller = controller();
        change(&mut controller);
        (controller.subscribers.iter().cloned().collect::<Vec<_>>(), snapshot(&controller))
    };
    for label in subscribers {
        crate::ipc::emit_label(app(), &label, "wsl-servers-event", json!({ "type": "state", "state": state }));
    }
}

fn server_id(distro: &str) -> String {
    format!("wsl:{distro}")
}

fn read_servers() -> Vec<Value> {
    let stored = crate::store::settings().get(crate::store::WSL_SERVERS_KEY);
    let list = stored.as_ref().and_then(|value| value.get("servers")).and_then(Value::as_array).cloned().unwrap_or_default();
    list.iter()
        .filter_map(|value| {
            let distro = value.get("distro").and_then(Value::as_str).filter(|distro| !distro.is_empty())?;
            let id = value.get("id").and_then(Value::as_str).filter(|id| !id.is_empty()).map(str::to_string).unwrap_or_else(|| server_id(distro));
            Some(json!({ "id": id, "distro": distro }))
        })
        .collect()
}

fn write_servers(servers: Vec<Value>) {
    crate::store::settings().set(crate::store::WSL_SERVERS_KEY, json!({ "servers": servers }));
}

fn id_of(config: &Value) -> &str {
    config.get("id").and_then(Value::as_str).unwrap_or_default()
}

fn distro_of(config: &Value) -> &str {
    config.get("distro").and_then(Value::as_str).unwrap_or_default()
}

fn set_runtime(id: &str, runtime: Value) {
    update(|controller| {
        for (config, current) in controller.servers.iter_mut() {
            if id_of(config) == id {
                *current = runtime.clone();
            }
        }
    });
}

fn has_server(id: &str, distro: &str) -> bool {
    controller().servers.iter().any(|(config, _)| id_of(config) == id && distro_of(config) == distro)
}

fn refresh_check(id: String, distro: String) {
    tauri::async_runtime::spawn(async move {
        let check = check_opencode(&distro).await;
        if has_server(&id, &distro) {
            update(|controller| {
                controller.opencode_checks.insert(distro, check);
            });
        }
    });
}

fn next_attempt(id: &str) -> u64 {
    let mut controller = controller();
    let attempt = controller.attempts.entry(id.to_string()).or_default();
    *attempt += 1;
    *attempt
}

fn current_attempt(id: &str, attempt: u64) -> bool {
    let controller = controller();
    controller.attempts.get(id) == Some(&attempt) && controller.servers.iter().any(|(config, _)| id_of(config) == id)
}

fn stop_sidecar(id: &str) {
    let existing = controller().sidecars.remove(id);
    if let Some(sidecar) = existing {
        sidecar.halt();
    }
}

async fn start_server(id: String) {
    let distro = {
        let controller = controller();
        match controller.servers.iter().find(|(config, _)| id_of(config) == id) {
            Some((config, _)) => distro_of(config).to_string(),
            None => return,
        }
    };
    let attempt = next_attempt(&id);
    stop_sidecar(&id);
    if !current_attempt(&id, attempt) {
        return;
    }
    set_runtime(&id, json!({ "kind": "starting" }));
    crate::logging::info("wsl sidecar starting", json!({ "id": id, "distro": distro }));
    match spawn_sidecar(&distro).await {
        Ok((url, password, sidecar, exited)) => {
            if !current_attempt(&id, attempt) {
                sidecar.halt();
                return;
            }
            let port = sidecar.port;
            controller().sidecars.insert(id.clone(), sidecar);
            set_runtime(&id, json!({ "kind": "ready", "url": url, "username": "opencode", "password": password }));
            let watch_id = id.clone();
            let watch_distro = distro.clone();
            tauri::async_runtime::spawn(async move {
                let Ok(code) = exited.await else { return };
                let mine = controller().sidecars.get(&watch_id).is_some_and(|sidecar| sidecar.port == port);
                if !mine {
                    return;
                }
                controller().sidecars.remove(&watch_id);
                let message = tp("desktop.wsl.error.serverExited", &[("code", code.map(|code| code.to_string()).unwrap_or_else(|| "null".into())), ("signal", "null".into())]);
                set_runtime(&watch_id, json!({ "kind": "failed", "message": message }));
                crate::logging::error("wsl sidecar exited", json!({ "id": watch_id, "distro": watch_distro, "code": code }));
            });
            refresh_check(id.clone(), distro.clone());
            crate::logging::info("wsl sidecar ready", json!({ "id": id, "distro": distro, "url": url }));
        }
        Err(message) => {
            if !current_attempt(&id, attempt) {
                return;
            }
            set_runtime(&id, json!({ "kind": "failed", "message": message }));
            crate::logging::error("wsl sidecar failed to start", json!({ "id": id, "distro": distro, "message": message }));
        }
    }
}

type Spawned = (String, String, Sidecar, tokio::sync::oneshot::Receiver<Option<i32>>);

async fn spawn_sidecar(distro: &str) -> Result<Spawned, String> {
    use tokio::io::{AsyncBufReadExt, AsyncWriteExt};
    crate::logging::info("spawning wsl sidecar", json!({ "distro": distro }));
    let opencode = resolve_opencode(distro).await.ok_or_else(|| tp("desktop.wsl.error.opencodeNotInstalled", &[("distro", distro.to_string())]))?;
    let port = crate::sidecar::free_port("127.0.0.1").map_err(|_| t("desktop.wsl.error.failedPort"))?;
    let password = uuid::Uuid::new_v4().to_string();
    let level = if crate::identity::identity().packaged { "WARN" } else { "INFO" };
    let script = [
        "set -euo pipefail".to_string(),
        r#"cd "$HOME" || cd /"#.to_string(),
        r#"PATH=$(awk -v RS=: -v ORS=: '$0 !~ /^\/mnt\//' <<<"$PATH" | sed "s/:$//")"#.to_string(),
        "export PATH".to_string(),
        "export WSLENV=".to_string(),
        "export OPENCODE_EXPERIMENTAL_DISABLE_FILEWATCHER=true".to_string(),
        "export OPENCODE_CLIENT=desktop".to_string(),
        format!("export OPENCODE_SERVER_USERNAME={}", shell_escape("opencode")),
        format!("export OPENCODE_SERVER_PASSWORD={}", shell_escape(&password)),
        r#"export XDG_STATE_HOME="$HOME/.local/state""#.to_string(),
        format!("exec {} --print-logs --log-level {level} serve --hostname 127.0.0.1 --port {port}", shell_escape(&opencode)),
    ]
    .join("\n");
    let mut command = tokio::process::Command::new(wsl_executable());
    command.args(wsl_args(&["bash", "-se"], Some(distro), None)).stdin(std::process::Stdio::piped()).stdout(std::process::Stdio::piped()).stderr(std::process::Stdio::piped()).kill_on_drop(true);
    hidden(&mut command);
    let mut child = command.spawn().map_err(|error| error.to_string())?;
    if let Some(mut stdin) = child.stdin.take() {
        let _ = stdin.write_all(script.as_bytes()).await;
    }
    let recent = std::sync::Arc::new(Mutex::new(std::collections::VecDeque::<String>::new()));
    for (stream, reader) in [("stdout", child.stdout.take().map(|out| Box::new(out) as Box<dyn tokio::io::AsyncRead + Unpin + Send>)), ("stderr", child.stderr.take().map(|err| Box::new(err) as Box<dyn tokio::io::AsyncRead + Unpin + Send>))] {
        let Some(reader) = reader else { continue };
        let recent = recent.clone();
        let distro = distro.to_string();
        tauri::async_runtime::spawn(async move {
            let mut lines = tokio::io::BufReader::new(reader).lines();
            while let Ok(Some(text)) = lines.next_line().await {
                if text.trim().is_empty() {
                    continue;
                }
                let mut recent = recent.lock().expect("wsl lock");
                recent.push_back(format!("[{stream}] {text}"));
                if recent.len() > RECENT_LINES {
                    recent.pop_front();
                }
                drop(recent);
                crate::logging::info("wsl sidecar", json!({ "distro": distro, "stream": stream, "text": text }));
            }
        });
    }
    let (stop_tx, stop_rx) = tokio::sync::oneshot::channel::<()>();
    let (exit_tx, mut exit_rx) = tokio::sync::oneshot::channel::<Option<i32>>();
    tauri::async_runtime::spawn(async move {
        tokio::select! {
            status = child.wait() => {
                let _ = exit_tx.send(status.ok().and_then(|status| status.code()));
            }
            _ = stop_rx => {
                let _ = child.kill().await;
            }
        }
    });
    let url = format!("http://127.0.0.1:{port}");
    let sidecar = Sidecar { stop: Some(stop_tx), port, distro: distro.to_string() };
    let deadline = tokio::time::Instant::now() + Duration::from_millis(HEALTH_TIMEOUT_MS);
    loop {
        if crate::sidecar::check_health(&url, Some(&password)).await {
            return Ok((url, password, sidecar, exit_rx));
        }
        if let Ok(code) = exit_rx.try_recv() {
            let output = recent.lock().expect("wsl lock").iter().cloned().collect::<Vec<_>>();
            let suffix = if output.is_empty() { String::new() } else { format!("\n{}", output.join("\n")) };
            return Err(tp("desktop.wsl.error.serverExitedBeforeHealthy", &[("code", code.map(|code| code.to_string()).unwrap_or_else(|| "null".into())), ("signal", "null".into()), ("output", suffix)]));
        }
        if tokio::time::Instant::now() >= deadline {
            sidecar.halt();
            return Err(tp("desktop.wsl.error.healthTimeout", &[("distro", distro.to_string()), ("timeout", HEALTH_TIMEOUT_MS.to_string())]));
        }
        tokio::time::sleep(Duration::from_millis(100)).await;
    }
}

fn now() -> i64 {
    chrono::Utc::now().timestamp_millis()
}

async fn run_job<F, Fut>(job: Value, runner: F) -> Result<(), String>
where
    F: FnOnce(watch::Receiver<bool>) -> Fut,
    Fut: std::future::Future<Output = Result<(), Failure>>,
{
    let (cancel_tx, cancel_rx) = watch::channel(false);
    let mut id = 0;
    update(|controller| {
        if let Some(previous) = controller.job_cancel.replace(cancel_tx) {
            let _ = previous.send(true);
        }
        controller.job_id += 1;
        id = controller.job_id;
        controller.job = job;
    });
    let result = runner(cancel_rx).await;
    update(|controller| {
        if controller.job_id == id {
            controller.job_cancel = None;
            controller.job = Value::Null;
        }
    });
    match result {
        Ok(()) | Err(Failure::Aborted) => Ok(()),
        Err(Failure::Message(message)) => Err(message),
    }
}

pub fn initialize() {
    if !cfg!(windows) {
        return;
    }
    let persisted = read_servers();
    update(|controller| {
        let previous = std::mem::take(&mut controller.servers);
        controller.servers = persisted
            .into_iter()
            .map(|config| {
                let runtime = previous.iter().find(|(existing, _)| id_of(existing) == id_of(&config)).map(|(_, runtime)| runtime.clone()).unwrap_or_else(|| json!({ "kind": "stopped" }));
                (config, runtime)
            })
            .collect();
    });
    let servers: Vec<(String, String)> = controller().servers.iter().map(|(config, _)| (id_of(config).to_string(), distro_of(config).to_string())).collect();
    for (id, distro) in servers.iter().cloned() {
        refresh_check(id, distro);
    }
    for (id, _) in servers {
        tauri::async_runtime::spawn(start_server(id));
    }
}

pub fn stop_all() {
    let sidecars: Vec<Sidecar> = {
        let mut controller = controller();
        let ids: Vec<String> = controller.servers.iter().map(|(config, _)| id_of(config).to_string()).collect();
        for id in ids {
            *controller.attempts.entry(id).or_default() += 1;
        }
        controller.sidecars.drain().map(|(_, sidecar)| sidecar).collect()
    };
    for sidecar in sidecars {
        sidecar.halt();
    }
}

fn unavailable_state() -> Value {
    json!({
        "runtime": { "available": false, "version": null, "error": t("desktop.wsl.error.windowsOnly") },
        "installed": [],
        "online": [],
        "distroProbes": {},
        "opencodeChecks": {},
        "pendingRestart": false,
        "servers": [],
        "job": null,
    })
}

pub async fn handle(window: &WebviewWindow, channel: &str, args: &[Value]) -> Option<Result<Value, String>> {
    if !channel.starts_with("wsl-servers-") {
        return None;
    }
    let arg = args.first().cloned().unwrap_or(Value::Null);
    if !cfg!(windows) {
        return Some(match channel {
            "wsl-servers-subscribe" => {
                crate::ipc::emit(window, "wsl-servers-event", json!({ "type": "state", "state": unavailable_state() }));
                Ok(Value::Null)
            }
            "wsl-servers-unsubscribe" => Ok(Value::Null),
            "wsl-servers-get-state" => Ok(unavailable_state()),
            _ => Err(t("desktop.wsl.error.windowsOnly")),
        });
    }
    let result: Result<Value, Failure> = async {
        match channel {
            "wsl-servers-subscribe" => {
                controller().subscribers.insert(window.label().to_string());
                Ok(Value::Null)
            }
            "wsl-servers-unsubscribe" => {
                controller().subscribers.remove(window.label());
                Ok(Value::Null)
            }
            "wsl-servers-get-state" => Ok(snapshot(&controller())),
            "wsl-servers-probe-runtime" => {
                run_job(json!({ "kind": "runtime", "startedAt": now() }), |cancel| async move {
                    let runtime = probe_runtime(Some(cancel)).await;
                    let available = runtime.get("available") == Some(&Value::Bool(true));
                    update(|controller| {
                        controller.pending_restart = controller.pending_restart && !available;
                        controller.runtime = runtime;
                    });
                    Ok(())
                })
                .await?;
                Ok(Value::Null)
            }
            "wsl-servers-refresh-distros" => {
                run_job(json!({ "kind": "distros", "startedAt": now() }), |cancel| async move {
                    let (installed, online) = distro_lists(Some(cancel)).await?;
                    update(|controller| {
                        controller.installed = installed;
                        controller.online = online;
                    });
                    Ok(())
                })
                .await?;
                Ok(Value::Null)
            }
            "wsl-servers-install-wsl" => {
                run_job(json!({ "kind": "install-wsl", "startedAt": now() }), |cancel| async move {
                    let script = [
                        "$ErrorActionPreference = 'Stop'",
                        "$process = Start-Process -FilePath 'wsl.exe' -Verb RunAs -ArgumentList @('--install','--no-distribution') -Wait -PassThru",
                        "if ($null -ne $process.ExitCode) { exit $process.ExitCode }",
                    ]
                    .join("; ");
                    let args: Vec<String> = ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-Command", &script].iter().map(|arg| arg.to_string()).collect();
                    let output = run_command("powershell.exe", &args, Some(cancel.clone()), INSTALL_TIMEOUT).await?;
                    if output.code != Some(0) {
                        return Err(Failure::Message(failure_text(&output, t("desktop.wsl.error.installWsl"))));
                    }
                    let runtime = probe_runtime(Some(cancel)).await;
                    let available = runtime.get("available") == Some(&Value::Bool(true));
                    update(|controller| {
                        controller.runtime = runtime;
                        controller.pending_restart = !available;
                    });
                    Ok(())
                })
                .await?;
                Ok(Value::Null)
            }
            "wsl-servers-install-distro" => {
                let name = require_distro(&arg)?;
                run_job(json!({ "kind": "install-distro", "distro": name, "startedAt": now() }), |cancel| async move {
                    let args: Vec<String> = ["--install", "-d", &name, "--web-download", "--no-launch"].iter().map(|arg| arg.to_string()).collect();
                    let output = run_command(&wsl_executable(), &args, Some(cancel.clone()), INSTALL_TIMEOUT).await?;
                    if output.code != Some(0) {
                        return Err(Failure::Message(failure_text(&output, tp("desktop.wsl.error.installDistro", &[("distro", name.clone())]))));
                    }
                    let (installed, online) = distro_lists(Some(cancel.clone())).await?;
                    let probe = probe_distro(&name, Some(cancel)).await;
                    update(|controller| {
                        controller.installed = installed;
                        controller.online = online;
                        controller.distro_probes.insert(name, probe);
                    });
                    Ok(())
                })
                .await?;
                Ok(Value::Null)
            }
            "wsl-servers-probe-addable" => {
                let distros: Vec<String> = arg.as_array().ok_or_else(|| Failure::Message("Invalid distro".into()))?.iter().filter_map(Value::as_str).filter(|value| valid_distro(value)).map(str::to_string).collect();
                if distros.is_empty() {
                    return Ok(Value::Null);
                }
                run_job(json!({ "kind": "probe-addable", "distros": distros, "startedAt": now() }), |cancel| async move {
                    let mut unique: Vec<String> = Vec::new();
                    for distro in distros {
                        if !unique.contains(&distro) {
                            unique.push(distro);
                        }
                    }
                    let missing: Vec<String> = unique.iter().filter(|distro| !controller().distro_probes.contains_key(*distro)).cloned().collect();
                    let probes = futures_util::future::join_all(missing.iter().map(|distro| probe_distro(distro, Some(cancel.clone())))).await;
                    if !probes.is_empty() {
                        update(|controller| {
                            for (distro, probe) in missing.iter().zip(probes) {
                                controller.distro_probes.insert(distro.clone(), probe);
                            }
                        });
                    }
                    let ready: Vec<String> = {
                        let controller = controller();
                        unique
                            .iter()
                            .filter(|distro| {
                                let probe = controller.distro_probes.get(*distro);
                                let flag = |key: &str| probe.and_then(|probe| probe.get(key)).and_then(Value::as_bool).unwrap_or(false);
                                flag("canExecute") && flag("hasBash") && flag("hasCurl") && !controller.opencode_checks.contains_key(*distro)
                            })
                            .cloned()
                            .collect()
                    };
                    let checks = futures_util::future::join_all(ready.iter().map(|distro| check_opencode(distro))).await;
                    if !checks.is_empty() {
                        update(|controller| {
                            for (distro, check) in ready.iter().zip(checks) {
                                controller.opencode_checks.insert(distro.clone(), check);
                            }
                        });
                    }
                    Ok(())
                })
                .await?;
                Ok(Value::Null)
            }
            "wsl-servers-open-terminal" => {
                let name = require_distro(&arg)?;
                let mut command = std::process::Command::new("cmd.exe");
                command.args(terminal_args(Some(&name))).stdin(std::process::Stdio::null()).stdout(std::process::Stdio::null()).stderr(std::process::Stdio::null());
                #[cfg(windows)]
                {
                    use std::os::windows::process::CommandExt;
                    command.creation_flags(0x0800_0000 | 0x0000_0008);
                }
                command.spawn().map_err(|error| Failure::Message(error.to_string()))?;
                Ok(Value::Null)
            }
            "wsl-servers-add" => {
                let distro = require_distro(&arg)?;
                let id = server_id(&distro);
                if controller().servers.iter().any(|(config, _)| id_of(config) == id) {
                    return Err(Failure::Message(tp("desktop.wsl.error.alreadyAdded", &[("distro", distro)])));
                }
                let config = json!({ "id": id, "distro": distro });
                let mut persisted = read_servers();
                persisted.push(config.clone());
                write_servers(persisted);
                update(|controller| controller.servers.push((config.clone(), json!({ "kind": "starting" }))));
                tauri::async_runtime::spawn(start_server(id));
                Ok(config)
            }
            "wsl-servers-remove" => {
                let id = require_string("server id", &arg)?;
                let distro = controller().servers.iter().find(|(config, _)| id_of(config) == id).map(|(config, _)| distro_of(config).to_string());
                next_attempt(&id);
                stop_sidecar(&id);
                write_servers(read_servers().into_iter().filter(|config| id_of(config) != id).collect());
                update(|controller| {
                    controller.servers.retain(|(config, _)| id_of(config) != id);
                    if let Some(distro) = &distro {
                        controller.distro_probes.remove(distro);
                        controller.opencode_checks.remove(distro);
                    }
                });
                Ok(Value::Null)
            }
            "wsl-servers-start" => {
                let id = require_string("server id", &arg)?;
                start_server(id).await;
                Ok(Value::Null)
            }
            _ => Err(Failure::Message(format!("No handler registered for '{channel}'"))),
        }
    }
    .await;
    Some(result.map_err(|error| match error {
        Failure::Message(message) => message,
        Failure::Aborted => "Aborted".into(),
    }))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn builds_wsl_arguments() {
        assert_eq!(wsl_args(&["bash", "-se"], Some("Debian"), None), vec!["-d", "Debian", "--", "bash", "-se"]);
        assert_eq!(wsl_args(&["true"], None, Some("root")), vec!["--user", "root", "--", "true"]);
        assert_eq!(terminal_args(Some("Ubuntu")), vec!["/c", "start", "", "wsl.exe", "-d", "Ubuntu"]);
        assert_eq!(shell_escape("it's"), r#"'it'"'"'s'"#);
    }

    #[test]
    fn validates_distro_names() {
        assert!(valid_distro("Ubuntu-24.04"));
        assert!(!valid_distro("-bad"));
        assert!(!valid_distro("a b"));
        assert!(require_distro(&json!("x;rm")).is_err());
        assert!(require_string("server id", &json!("")).is_err());
    }

    #[test]
    fn decodes_utf16_output_from_wsl() {
        let text = "  NAME      STATE           VERSION\r\n* Debian    Running         2\r\n  Ubuntu    Stopped         2\r\n";
        let mut bytes = vec![0xff, 0xfe];
        bytes.extend(text.encode_utf16().flat_map(|unit| unit.to_le_bytes()));
        let decoded = decode_output(&bytes);
        assert_eq!(decoded, text);
        let without_bom: Vec<u8> = text.encode_utf16().flat_map(|unit| unit.to_le_bytes()).collect();
        assert_eq!(decode_output(&without_bom), text);
        assert_eq!(decode_output(b"plain"), "plain");
        assert_eq!(
            parse_installed(&decoded),
            vec![json!({ "name": "Debian", "version": 2, "isDefault": true }), json!({ "name": "Ubuntu", "version": 2, "isDefault": false })]
        );
    }

    #[test]
    fn parses_online_distros() {
        let text = "The following is a list of valid distributions.\n\nNAME            FRIENDLY NAME\nUbuntu          Ubuntu\nDebian          Debian GNU/Linux\n";
        assert_eq!(parse_online(text), vec![json!({ "name": "Ubuntu", "label": "Ubuntu" }), json!({ "name": "Debian", "label": "Debian GNU/Linux" })]);
    }

    #[test]
    fn checks_the_opencode_version() {
        assert_eq!(opencode_check("D", Some("/o"), Some("1.0"), "1.0")["matchesDesktop"], json!(true));
        assert_eq!(opencode_check("D", Some("/o"), Some("0.9"), "1.0")["matchesDesktop"], json!(false));
        assert_eq!(opencode_check("D", Some("/o"), None, "1.0")["matchesDesktop"], Value::Null);
        assert_eq!(opencode_check("D", None, None, "1.0")["resolvedPath"], Value::Null);
        assert_eq!(summarize("  a \n\n b "), "a\nb");
    }
}
