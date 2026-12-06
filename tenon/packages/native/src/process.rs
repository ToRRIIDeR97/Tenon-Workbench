use std::collections::HashMap;
use std::io::Write;
use std::process::{Command, Stdio};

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
    let mut child = command.spawn()?;
    let writer = match (request.stdin, child.stdin.take()) {
        (Some(bytes), Some(mut pipe)) => Some(std::thread::spawn(move || {
            let _ = pipe.write_all(&bytes);
        })),
        _ => None,
    };
    let output = child.wait_with_output()?;
    if let Some(writer) = writer {
        let _ = writer.join();
    }
    Ok(Output {
        code: output.status.code().unwrap_or(-1),
        stdout: output.stdout,
        stderr: output.stderr,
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
        })
        .is_err());
    }
}
