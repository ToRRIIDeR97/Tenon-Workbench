use std::io::{Error, ErrorKind};
use std::path::Path;
use std::process::Stdio;
use std::sync::Arc;
use std::time::Duration;

use serde_json::Value;
use tenon_engine::llm::parse;
use tokio::io::{AsyncWriteExt, BufReader};
use tokio::process::{Child, ChildStdin, ChildStdout};
use tokio::sync::{oneshot, watch, Mutex};
use tokio::time::timeout;

use super::failure::Failure;
use super::session::Session;
use crate::process;
use crate::rpc::read_line;

const MAX_LINE_BYTES: usize = 10 * 1024 * 1024;
const PATIENCE: Duration = Duration::from_secs(2);

pub struct Program<'a> {
    pub name: &'a str,
    pub args: &'a [String],
    pub folder: &'a str,
    pub env: &'a [(String, String)],
}

pub struct Local {
    input: Mutex<Option<ChildStdin>>,
    id: Option<u32>,
    stop: std::sync::Mutex<Option<oneshot::Sender<()>>>,
    ended: watch::Receiver<bool>,
}

pub struct Started {
    child: Child,
    output: ChildStdout,
    stop: oneshot::Receiver<()>,
    ended: watch::Sender<bool>,
}

fn explain(error: &Error, program: &Program) -> Failure {
    let name = program.name;
    let bare = !name.contains('/') && Path::new(program.folder).is_dir();
    Failure::plain(match error.kind() {
        ErrorKind::NotFound if bare => format!("Executable not found in $PATH: \"{name}\""),
        ErrorKind::NotFound => format!("ENOENT: no such file or directory, posix_spawn '{name}'"),
        ErrorKind::PermissionDenied => format!("EACCES: permission denied, posix_spawn '{name}'"),
        _ => error.to_string(),
    })
}

async fn finish(child: &mut Child) {
    if timeout(PATIENCE, child.wait()).await.is_ok() {
        return;
    }
    process::end(child);
    if timeout(PATIENCE, child.wait()).await.is_err() {
        let _ = child.start_kill();
    }
}

impl Local {
    pub fn start(program: &Program) -> Result<(Self, Started), Failure> {
        let mut command = process::command(program.name, program.args, program.folder);
        command.envs(program.env.iter().map(|(name, value)| (name, value)));
        command.stdin(Stdio::piped()).stdout(Stdio::piped());
        command.stderr(Stdio::null());
        let mut child = command.spawn().map_err(|error| explain(&error, program))?;
        let pipes = child.stdin.take().zip(child.stdout.take());
        let (input, output) = pipes.ok_or_else(|| Failure::plain("Not connected"))?;
        let (stop, stopped) = oneshot::channel();
        let (ending, ended) = watch::channel(false);
        let local = Self {
            input: Mutex::new(Some(input)),
            id: child.id(),
            stop: std::sync::Mutex::new(Some(stop)),
            ended,
        };
        let started = Started {
            child,
            output,
            stop: stopped,
            ended: ending,
        };
        Ok((local, started))
    }

    pub fn id(&self) -> Option<u32> {
        self.id.filter(|_| !*self.ended.borrow())
    }

    pub async fn send(&self, message: &Value) -> Result<(), Failure> {
        let mut input = self.input.lock().await;
        let input = input.as_mut();
        let input = input.ok_or_else(|| Failure::plain("Not connected"))?;
        let line = format!("{message}\n");
        let _ = input.write_all(line.as_bytes()).await;
        let _ = input.flush().await;
        Ok(())
    }

    pub fn stop(&self) {
        let mut stop = self.stop.lock().unwrap_or_else(|error| error.into_inner());
        stop.take();
    }

    pub async fn close(&self) {
        self.stop();
        let _ = self.ended.clone().wait_for(|ended| *ended).await;
    }
}

impl Started {
    pub fn follow(mut self, session: &Arc<Session>, local: fn(&Session) -> Option<&Local>) {
        let session = Arc::downgrade(session);
        tokio::spawn(async move {
            let mut output = BufReader::new(self.output);
            loop {
                let line = tokio::select! {
                    _ = &mut self.stop => break,
                    line = read_line(&mut output, MAX_LINE_BYTES) => line,
                };
                let Some(line) = line else {
                    break;
                };
                if let Some(session) = session.upgrade() {
                    if let Some(message) = parse(String::from_utf8_lossy(&line).trim_end()) {
                        session.receive(&message);
                    }
                }
            }
            if let Some(session) = session.upgrade() {
                if let Some(local) = local(&session) {
                    let waiting = Duration::from_millis(100);
                    if let Ok(mut input) = timeout(waiting, local.input.lock()).await {
                        input.take();
                    }
                }
            }
            finish(&mut self.child).await;
            let _ = self.ended.send(true);
            if let Some(session) = session.upgrade() {
                session.ended();
            }
        });
    }
}
