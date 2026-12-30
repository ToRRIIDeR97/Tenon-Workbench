use std::collections::HashMap;
use std::io::{Error, Read, Write};
use std::process::{Child, Command, ExitStatus, Stdio};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;
use std::thread::JoinHandle;
use std::time::{Duration, Instant};

pub struct Output {
    pub code: i32,
    pub stdout: Vec<u8>,
    pub stderr: Vec<u8>,
}

pub struct Request {
    pub command: String,
    pub args: Vec<String>,
    pub cwd: Option<String>,
    pub env: Option<HashMap<String, String>>,
    pub stdin: Option<Vec<u8>>,
    pub max_output_bytes: Option<usize>,
    pub timeout: Option<Duration>,
}

const POLL: Duration = Duration::from_millis(2);
const SLOWEST_POLL: Duration = Duration::from_millis(50);

fn collect(
    mut pipe: impl Read + Send + 'static,
    limit: usize,
    overflowed: Arc<AtomicBool>,
) -> JoinHandle<std::io::Result<Vec<u8>>> {
    std::thread::spawn(move || {
        let mut kept = Vec::new();
        let mut chunk = [0u8; 64 * 1024];
        loop {
            let read = pipe.read(&mut chunk)?;
            if read == 0 {
                return Ok(kept);
            }
            if kept.len() + read > limit {
                overflowed.store(true, Ordering::Relaxed);
            } else {
                kept.extend_from_slice(&chunk[..read]);
            }
        }
    })
}

fn wait(
    child: &mut Child,
    deadline: Option<Instant>,
    overflowed: &AtomicBool,
) -> std::io::Result<ExitStatus> {
    let mut pause = POLL;
    loop {
        if let Some(status) = child.try_wait()? {
            return Ok(status);
        }
        let late = deadline.is_some_and(|deadline| Instant::now() >= deadline);
        if late || overflowed.load(Ordering::Relaxed) {
            let _ = child.kill();
            child.wait()?;
            let reason = if late {
                "timed out"
            } else {
                "produced too much output"
            };
            return Err(Error::other(format!("process {reason}")));
        }
        std::thread::sleep(pause);
        pause = (pause * 2).min(SLOWEST_POLL);
    }
}

fn joined(reader: JoinHandle<std::io::Result<Vec<u8>>>) -> std::io::Result<Vec<u8>> {
    reader
        .join()
        .map_err(|_| Error::other("process output reader panicked"))?
}

pub fn run(request: Request) -> std::io::Result<Output> {
    let mut command = Command::new(&request.command);
    command
        .args(&request.args)
        .stdin(if request.stdin.is_some() {
            Stdio::piped()
        } else {
            Stdio::null()
        })
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    if let Some(cwd) = &request.cwd {
        command.current_dir(cwd);
    }
    if let Some(env) = &request.env {
        command.env_clear().envs(env);
    }
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        command.creation_flags(0x0800_0000);
    }
    let deadline = request.timeout.map(|timeout| Instant::now() + timeout);
    let limit = request.max_output_bytes.unwrap_or(usize::MAX);
    let overflowed = Arc::new(AtomicBool::new(false));
    let mut child = command.spawn()?;
    let writer = match (request.stdin, child.stdin.take()) {
        (Some(bytes), Some(mut pipe)) => Some(std::thread::spawn(move || {
            let _ = pipe.write_all(&bytes);
        })),
        _ => None,
    };
    let stdout = child
        .stdout
        .take()
        .map(|pipe| collect(pipe, limit, overflowed.clone()));
    let stderr = child
        .stderr
        .take()
        .map(|pipe| collect(pipe, limit, overflowed.clone()));
    let status = wait(&mut child, deadline, &overflowed);
    if let Some(writer) = writer {
        let _ = writer.join();
    }
    let stdout = stdout.map(joined).transpose()?.unwrap_or_default();
    let stderr = stderr.map(joined).transpose()?.unwrap_or_default();
    let status = status?;
    if overflowed.load(Ordering::Relaxed) {
        return Err(Error::other("process produced too much output"));
    }
    Ok(Output {
        code: status.code().unwrap_or(-1),
        stdout,
        stderr,
    })
}

#[cfg(test)]
mod tests {
    use super::{run, Request};

    #[test]
    fn runs_a_command_with_stdin_and_captures_output() {
        let output = run(Request {
            command: "git".into(),
            args: vec!["hash-object".into(), "--stdin".into()],
            cwd: None,
            env: None,
            stdin: Some(b"hello\n".to_vec()),
            max_output_bytes: None,
            timeout: None,
        })
        .expect("git");
        assert_eq!(output.code, 0);
        assert_eq!(
            String::from_utf8(output.stdout).expect("utf8").trim(),
            "ce013625030ba8dba906f756967f9e9ca394464a"
        );
    }

    #[test]
    fn reports_exit_codes_and_stderr() {
        let output = run(Request {
            command: "git".into(),
            args: vec!["definitely-not-a-command".into()],
            cwd: None,
            env: None,
            stdin: None,
            max_output_bytes: None,
            timeout: None,
        })
        .expect("git");
        assert_ne!(output.code, 0);
        assert!(!output.stderr.is_empty());
    }

    #[test]
    fn fails_to_spawn_a_missing_binary() {
        assert!(run(Request {
            command: "tenon-missing-binary".into(),
            args: vec![],
            cwd: None,
            env: None,
            stdin: None,
            max_output_bytes: None,
            timeout: None,
        })
        .is_err());
    }

    #[test]
    fn stops_output_past_the_limit() {
        let error = run(Request {
            command: "git".into(),
            args: vec!["help".into(), "-a".into()],
            cwd: None,
            env: None,
            stdin: None,
            max_output_bytes: Some(16),
            timeout: None,
        })
        .err()
        .expect("limit");
        assert!(error.to_string().contains("too much output"));
    }

    #[cfg(unix)]
    #[test]
    fn kills_a_process_past_its_timeout() {
        let started = std::time::Instant::now();
        let error = run(Request {
            command: "sleep".into(),
            args: vec!["30".into()],
            cwd: None,
            env: None,
            stdin: None,
            max_output_bytes: None,
            timeout: Some(std::time::Duration::from_millis(50)),
        })
        .err()
        .expect("timeout");
        assert!(error.to_string().contains("timed out"));
        assert!(started.elapsed() < std::time::Duration::from_secs(5));
    }
}
