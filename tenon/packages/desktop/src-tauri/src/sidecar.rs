use crate::logging::{self, Level};
use serde_json::{json, Value};
use std::collections::BTreeMap;
use std::net::{SocketAddr, TcpListener};
use std::path::PathBuf;
use std::process::Stdio;
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};
use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};
use tokio::process::{ChildStdin, Command};
use tokio::sync::{oneshot, watch};

const MARKER: &str = "\u{0}tenon-sidecar\u{0}";
const START_STALL_TIMEOUT: Duration = Duration::from_secs(60);
const STOP_TIMEOUT: Duration = Duration::from_secs(6);
const INITIAL_DELAY_MS: u64 = 1_000;
const MAX_DELAY_MS: u64 = 30_000;
const MAX_RESTARTS: usize = 5;
const RESTART_WINDOW: Duration = Duration::from_secs(600);

pub fn restart_delay(recent: usize) -> Duration {
    Duration::from_millis(MAX_DELAY_MS.min(INITIAL_DELAY_MS.saturating_mul(1u64 << recent.min(16))))
}

pub fn free_port(hostname: &str) -> std::io::Result<u16> {
    Ok(TcpListener::bind((hostname, 0))?.local_addr()?.port())
}

pub fn is_port_free(hostname: &str, port: u16) -> bool {
    TcpListener::bind((hostname, port)).is_ok()
}

pub fn binary_path() -> PathBuf {
    if let Ok(path) = std::env::var("TENON_SIDECAR_PATH") {
        if !crate::identity::identity().packaged {
            return PathBuf::from(path);
        }
    }
    let name = if cfg!(windows) { "tenon-server.exe" } else { "tenon-server" };
    std::env::current_exe()
        .ok()
        .and_then(|exe| exe.parent().map(|dir| dir.join(name)))
        .unwrap_or_else(|| PathBuf::from(name))
}

pub fn sidecar_env(base: impl Iterator<Item = (String, String)>, extra: &BTreeMap<String, String>) -> BTreeMap<String, String> {
    let mut env: BTreeMap<String, String> = base.collect();
    env.remove("DEBUG");
    if cfg!(target_os = "linux") {
        env.remove("LD_PRELOAD");
    }
    env.extend(extra.iter().map(|(key, value)| (key.clone(), value.clone())));
    env
}

pub struct Process {
    stdin: tokio::sync::Mutex<Option<ChildStdin>>,
    exited: watch::Receiver<Option<i32>>,
    pid: Option<u32>,
}

impl Process {
    pub async fn exited(&self) -> i32 {
        let mut rx = self.exited.clone();
        loop {
            if let Some(code) = *rx.borrow() {
                return code;
            }
            if rx.changed().await.is_err() {
                return -1;
            }
        }
    }

    fn has_exited(&self) -> bool {
        self.exited.borrow().is_some()
    }

    fn kill(&self) {
        if let Some(pid) = self.pid.filter(|_| !self.has_exited()) {
            kill_pid(pid);
        }
    }

    pub async fn stop(&self) {
        if self.has_exited() {
            return;
        }
        if let Some(stdin) = self.stdin.lock().await.as_mut() {
            let _ = stdin.write_all(b"{\"type\":\"stop\"}\n").await;
            let _ = stdin.flush().await;
        }
        if tokio::time::timeout(STOP_TIMEOUT, self.exited()).await.is_err() {
            self.kill();
        }
    }
}

#[cfg(unix)]
fn kill_pid(pid: u32) {
    unsafe {
        libc::kill(pid as i32, libc::SIGKILL);
    }
}

#[cfg(windows)]
fn kill_pid(pid: u32) {
    let mut command = std::process::Command::new("taskkill");
    command.args(["/PID", &pid.to_string(), "/T", "/F"]);
    crate::platform::hide_console_std(&mut command);
    let _ = command.status();
}

pub struct SpawnOptions {
    pub hostname: String,
    pub port: u16,
    pub password: String,
    pub user_data: PathBuf,
    pub env: BTreeMap<String, String>,
}

pub async fn spawn(options: &SpawnOptions) -> Result<(Arc<Process>, oneshot::Receiver<Result<(), String>>), String> {
    let binary = binary_path();
    let mut command = Command::new(&binary);
    command
        .current_dir(crate::identity::paths().home.clone())
        .env_clear()
        .envs(sidecar_env(std::env::vars(), &options.env))
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .kill_on_drop(true);
    crate::platform::hide_console(&mut command);
    let mut child = command.spawn().map_err(|error| format!("Failed to start sidecar {}: {error}", binary.display()))?;
    let pid = child.id();
    let mut stdin = child.stdin.take().ok_or("sidecar stdin unavailable")?;
    let stdout = child.stdout.take().ok_or("sidecar stdout unavailable")?;
    let stderr = child.stderr.take().ok_or("sidecar stderr unavailable")?;
    let (exit_tx, exit_rx) = watch::channel(None);
    let (ready_tx, ready_rx) = oneshot::channel::<Result<(), String>>();
    let ready_tx = Arc::new(Mutex::new(Some(ready_tx)));
    let settle = {
        let ready_tx = ready_tx.clone();
        move |result: Result<(), String>| {
            if let Some(tx) = ready_tx.lock().expect("sidecar lock").take() {
                let _ = tx.send(result);
            }
        }
    };

    let process = Arc::new(Process {
        stdin: tokio::sync::Mutex::new(None),
        exited: exit_rx,
        pid,
    });

    let on_line = settle.clone();
    tokio::spawn(async move {
        let mut lines = BufReader::new(stdout).lines();
        while let Ok(Some(line)) = lines.next_line().await {
            if let Some(rest) = line.find(MARKER).map(|index| &line[index + MARKER.len()..]) {
                let message: Value = serde_json::from_str(rest).unwrap_or(Value::Null);
                match message.get("type").and_then(Value::as_str) {
                    Some("ready") => on_line(Ok(())),
                    Some("error") => {
                        let text = message
                            .pointer("/error/message")
                            .and_then(Value::as_str)
                            .unwrap_or("sidecar failed")
                            .to_string();
                        on_line(Err(text));
                    }
                    _ => {}
                }
                continue;
            }
            logging::write("server", "stdout", json!({ "message": line }), Level::Info);
        }
    });
    tokio::spawn(async move {
        let mut lines = BufReader::new(stderr).lines();
        while let Ok(Some(line)) = lines.next_line().await {
            logging::write("server", "stderr", json!({ "message": line }), Level::Warn);
        }
    });

    let start = json!({
        "type": "start",
        "hostname": options.hostname,
        "port": options.port,
        "password": options.password,
        "userDataPath": options.user_data.to_string_lossy(),
    });
    stdin
        .write_all(format!("{start}\n").as_bytes())
        .await
        .map_err(|error| format!("Failed to start sidecar: {error}"))?;
    *process.stdin.lock().await = Some(stdin);

    let on_exit = settle.clone();
    tokio::spawn(async move {
        let code = child.wait().await.ok().and_then(|status| status.code()).unwrap_or(-1);
        logging::write("utility", "sidecar exited", json!({ "code": code }), Level::Warn);
        on_exit(Err(format!("Sidecar exited before ready with code {code}")));
        let _ = exit_tx.send(Some(code));
    });

    let stall = settle;
    let watched = process.clone();
    tokio::spawn(async move {
        tokio::time::sleep(START_STALL_TIMEOUT).await;
        if ready_tx.lock().expect("sidecar lock").is_some() {
            stall(Err(format!("Sidecar did not become ready within {}ms", START_STALL_TIMEOUT.as_millis())));
            watched.kill();
        }
    });
    Ok((process, ready_rx))
}

pub async fn check_health(url: &str, password: Option<&str>) -> bool {
    let client = reqwest::Client::builder().no_proxy().timeout(Duration::from_secs(3)).build();
    let Ok(client) = client else { return false };
    for path in ["/global/health", "/api/health"] {
        let mut request = client.get(format!("{url}{path}"));
        if let Some(password) = password {
            request = request.basic_auth("opencode", Some(password));
        }
        if request.send().await.is_ok_and(|response| response.status().is_success()) {
            return true;
        }
    }
    false
}

pub struct Supervisor {
    current: Mutex<Option<Arc<Process>>>,
    stopped: Mutex<bool>,
    restarts: Mutex<Vec<Instant>>,
    held: Mutex<Option<TcpListener>>,
    options: SpawnOptions,
}

impl Supervisor {
    pub async fn start(options: SpawnOptions) -> Result<Arc<Self>, String> {
        let supervisor = Arc::new(Self {
            current: Mutex::new(None),
            stopped: Mutex::new(false),
            restarts: Mutex::new(Vec::new()),
            held: Mutex::new(None),
            options,
        });
        let (process, ready) = spawn(&supervisor.options).await?;
        *supervisor.current.lock().expect("sidecar lock") = Some(process.clone());
        ready.await.unwrap_or_else(|_| Err("sidecar ready channel closed".into()))?;
        supervisor.clone().watch(process);
        Ok(supervisor)
    }

    fn is_stopped(&self) -> bool {
        *self.stopped.lock().expect("sidecar lock")
    }

    fn is_current(&self, process: &Arc<Process>) -> bool {
        self.current.lock().expect("sidecar lock").as_ref().is_some_and(|current| Arc::ptr_eq(current, process))
    }

    fn watch(self: Arc<Self>, process: Arc<Process>) {
        tokio::spawn(async move {
            let code = process.exited().await;
            if self.is_stopped() || !self.is_current(&process) {
                return;
            }
            logging::write("utility", "sidecar exited unexpectedly", json!({ "code": code }), Level::Warn);
            self.restart().await;
        });
    }

    fn hold(&self) {
        let mut held = self.held.lock().expect("sidecar lock");
        if held.is_some() {
            return;
        }
        let address: SocketAddr = match format!("{}:{}", self.options.hostname, self.options.port).parse() {
            Ok(address) => address,
            Err(_) => return,
        };
        match TcpListener::bind(address) {
            Ok(listener) => *held = Some(listener),
            Err(error) => logging::write(
                "utility",
                "sidecar port hold failed",
                json!({ "error": error.to_string() }),
                Level::Warn,
            ),
        }
    }

    fn release(&self) {
        self.held.lock().expect("sidecar lock").take();
    }

    fn restart(self: Arc<Self>) -> std::pin::Pin<Box<dyn std::future::Future<Output = ()> + Send>> {
        Box::pin(async move {
            self.hold();
            if self.is_stopped() {
                return self.release();
            }
            let now = Instant::now();
            let delay = {
                let mut restarts = self.restarts.lock().expect("sidecar lock");
                restarts.retain(|at| now.duration_since(*at) < RESTART_WINDOW);
                if restarts.len() >= MAX_RESTARTS {
                    logging::write(
                        "utility",
                        "sidecar restart limit reached",
                        json!({ "restarts": restarts.len() }),
                        Level::Warn,
                    );
                    return;
                }
                let delay = restart_delay(restarts.len());
                restarts.push(now);
                delay
            };
            tokio::time::sleep(delay).await;
            if self.is_stopped() {
                return self.release();
            }
            let attempt = self.restarts.lock().expect("sidecar lock").len();
            logging::write(
                "utility",
                "restarting sidecar",
                json!({ "attempt": attempt, "delay": delay.as_millis() as u64 }),
                Level::Warn,
            );
            self.release();
            if self.is_stopped() {
                return;
            }
            match spawn(&self.options).await {
                Ok((process, ready)) => {
                    *self.current.lock().expect("sidecar lock") = Some(process.clone());
                    match ready.await.unwrap_or_else(|_| Err("sidecar ready channel closed".into())) {
                        Ok(()) => {
                            logging::write("utility", "sidecar restarted", Value::Null, Level::Warn);
                            self.watch(process);
                        }
                        Err(error) => {
                            if self.is_stopped() || !self.is_current(&process) {
                                return;
                            }
                            logging::write("utility", "sidecar restart failed", json!({ "error": error }), Level::Warn);
                            self.restart().await;
                        }
                    }
                }
                Err(error) => {
                    logging::write("utility", "sidecar restart failed", json!({ "error": error }), Level::Warn);
                    self.restart().await;
                }
            }
        })
    }

    pub async fn stop(&self) {
        *self.stopped.lock().expect("sidecar lock") = true;
        let current = self.current.lock().expect("sidecar lock").clone();
        if let Some(process) = current {
            process.stop().await;
        }
        self.release();
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn backs_off_exponentially_up_to_thirty_seconds() {
        assert_eq!(restart_delay(0), Duration::from_secs(1));
        assert_eq!(restart_delay(3), Duration::from_secs(8));
        assert_eq!(restart_delay(10), Duration::from_secs(30));
    }

    #[test]
    fn strips_debug_and_preload_variables() {
        let base = vec![("DEBUG".to_string(), "*".to_string()), ("PATH".to_string(), "/bin".to_string())];
        let extra = BTreeMap::from([("TENON_X".to_string(), "1".to_string())]);
        let env = sidecar_env(base.into_iter(), &extra);
        assert!(!env.contains_key("DEBUG"));
        assert_eq!(env.get("TENON_X").map(String::as_str), Some("1"));
    }

    #[test]
    fn finds_a_free_loopback_port() {
        let port = free_port("127.0.0.1").unwrap();
        assert!(port > 0);
        assert!(is_port_free("127.0.0.1", port));
    }
}
