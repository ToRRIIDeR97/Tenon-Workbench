use std::future::Future;
use std::time::Duration;

use serde_json::{json, Value};
use tenon_engine::json::js_number;

use super::args::{decode, maybe, need, text, Field, Kind};
use super::paths::{self, Folder};
use super::truncate::Limits;
use super::{failed, Host, Output, Result, ToolError};
use crate::permission::Ask;
use crate::shell::{resolve, run as run_job, scan, Job, Scan};

const FIELDS: [Field; 3] = [
    need("command", Kind::Text),
    maybe("timeout", Kind::Positive),
    maybe("workdir", Kind::Text),
];
pub const DEFAULT_TIMEOUT_MS: f64 = 120_000.0;

pub struct Shell<'a> {
    pub path: &'a str,
    pub default_timeout_ms: f64,
}

async fn ask<H: Host>(host: &H, scan: Scan, command: &str) -> Result<()> {
    if !scan.folders.is_empty() {
        let patterns: Vec<_> = scan
            .folders
            .iter()
            .map(|folder| paths::all_in(folder))
            .collect();
        let ask = Ask {
            permission: "external_directory".into(),
            patterns: patterns.clone(),
            always: patterns.clone(),
            metadata: json!({
                "command": command,
                "directories": scan.folders,
                "patterns": patterns,
            }),
        };
        host.ask(ask).await?;
    }
    if scan.patterns.is_empty() {
        return Ok(());
    }
    let ask = Ask {
        permission: "bash".into(),
        patterns: scan.patterns,
        always: scan.always,
        metadata: json!({ "command": command }),
    };
    Ok(host.ask(ask).await?)
}

pub async fn allow<H: Host>(
    host: &H,
    folder: &Folder<'_>,
    shell: &str,
    command: &str,
    workdir: &str,
) -> Result<String> {
    let cwd = match workdir {
        "" => folder.directory.to_owned(),
        path => resolve(folder.directory, path, shell),
    };
    let mut found = scan(command, &cwd, shell, folder).map_err(ToolError::Failed)?;
    if !folder.has(&cwd) && !found.folders.contains(&cwd) {
        found.folders.push(cwd.clone());
    }
    ask(host, found, command).await?;
    Ok(cwd)
}

pub async fn run<H: Host>(
    host: &H,
    folder: &Folder<'_>,
    limits: &Limits<'_>,
    shell: &Shell<'_>,
    stop: impl Future<Output = ()>,
    args: Value,
) -> Result<Output> {
    let args = decode("bash", args, &FIELDS)?;
    let command = text(&args, "command");
    let timeout = args.get("timeout").and_then(Value::as_f64);
    let timeout = timeout.unwrap_or(shell.default_timeout_ms);
    let cwd = allow(host, folder, shell.path, command, text(&args, "workdir")).await?;

    let job = Job {
        shell: shell.path,
        command,
        cwd: &cwd,
        env: host.shell_env(&cwd).await,
        timeout: Duration::from_secs_f64(timeout / 1000.0),
        folder: limits.folder,
        max_lines: limits.max_lines,
        max_bytes: limits.max_bytes,
    };
    let progress = |output: String| host.progress(None, json!({ "output": output }));
    let done = match run_job(&job, stop, progress).await {
        Ok(done) => done,
        Err(error) => return failed(error.to_string()),
    };

    let mut output = done.output;
    if output.is_empty() {
        output = "(no output)".into();
    }
    if let Some(file) = done.file.as_ref().filter(|_| done.cut) {
        output = format!("...output truncated...\n\nFull output saved to: {file}\n\n{output}");
    }
    let mut notes = Vec::new();
    if done.expired {
        notes.push(format!(
            "shell tool terminated command after exceeding timeout {} ms. If this command is expected to take longer and is not waiting for interactive input, retry with a larger timeout value in milliseconds.",
            js_number(timeout)
        ));
    }
    if done.stopped {
        notes.push("User aborted the command".into());
    }
    if !notes.is_empty() {
        let notes = notes.join("\n");
        output += &format!("\n\n<shell_metadata>\n{notes}\n</shell_metadata>");
    }
    let shown = if done.shown.is_empty() {
        output.clone()
    } else {
        done.shown
    };
    let mut metadata = json!({
        "output": shown,
        "exit": done.code,
        "truncated": done.cut,
    });
    if let Some(file) = done.file.filter(|_| done.cut) {
        metadata["outputPath"] = file.into();
    }
    Ok(Output {
        title: command.into(),
        output,
        metadata,
        attachments: Vec::new(),
    })
}
