pub mod args;
pub mod edit;
pub mod files;
pub mod glob;
pub mod grep;
pub mod lsp;
pub mod patch;
pub mod paths;
pub mod question;
pub mod read;
pub mod shell;
pub mod skill;
pub mod todo;
pub mod truncate;
pub mod webfetch;
pub mod websearch;
pub mod write;

use std::fmt;
use std::future::Future;

use serde_json::{json, Map, Value};

use tenon_engine::context::instructions::File;

use crate::permission::{Ask, Refusal};
use files::{Bom, FileError};
use paths::Folder;

pub const DEFINITIONS: &str = include_str!("definitions.json");

pub trait Host: Sync {
    fn ask(&self, ask: Ask) -> impl Future<Output = Result<(), Refusal>> + Send;
    fn progress(&self, title: Option<String>, metadata: Value) -> impl Future<Output = ()> + Send;
    fn publish(&self, kind: &str, data: Value);
    fn format(&self, file: &str) -> impl Future<Output = bool> + Send;
    fn touch(&self, file: &str) -> impl Future<Output = ()> + Send;
    fn diagnostics(&self) -> impl Future<Output = Map<String, Value>> + Send;
    fn warm(&self, file: &str);
    fn nearby_instructions(&self, file: &str) -> impl Future<Output = Vec<File>> + Send;
    fn save_todos(&self, todos: Value) -> impl Future<Output = Result<()>> + Send;
    fn shell_env(&self, cwd: &str) -> impl Future<Output = Vec<(String, String)>> + Send;
    fn question(&self, questions: Value) -> impl Future<Output = Result<Vec<Vec<String>>>> + Send;
}

#[derive(Clone, Debug, PartialEq)]
pub struct Output {
    pub title: String,
    pub output: String,
    pub metadata: Value,
    pub attachments: Vec<Attachment>,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Attachment {
    pub mime: String,
    pub url: String,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub enum ToolError {
    Refused(Refusal),
    Failed(String),
}

impl fmt::Display for ToolError {
    fn fmt(&self, out: &mut fmt::Formatter) -> fmt::Result {
        match self {
            Self::Refused(refusal) => refusal.fmt(out),
            Self::Failed(message) => out.write_str(message),
        }
    }
}

impl std::error::Error for ToolError {}

impl From<Refusal> for ToolError {
    fn from(refusal: Refusal) -> Self {
        Self::Refused(refusal)
    }
}

impl From<FileError> for ToolError {
    fn from(error: FileError) -> Self {
        Self::Failed(error.to_string())
    }
}

type Result<T, E = ToolError> = std::result::Result<T, E>;

fn failed<T>(message: impl Into<String>) -> Result<T> {
    Err(ToolError::Failed(message.into()))
}

async fn ask_any<H: Host>(
    host: &H,
    permission: &str,
    pattern: &str,
    metadata: Value,
) -> Result<()> {
    let ask = Ask {
        permission: permission.into(),
        patterns: vec![pattern.into()],
        always: vec!["*".into()],
        metadata,
    };
    Ok(host.ask(ask).await?)
}

async fn ask_edit<H: Host>(host: &H, patterns: Vec<String>, metadata: Value) -> Result<()> {
    let ask = Ask {
        permission: "edit".into(),
        patterns,
        always: vec!["*".into()],
        metadata,
    };
    Ok(host.ask(ask).await?)
}

async fn allow_outside<H: Host>(
    host: &H,
    folder: &Folder<'_>,
    target: &str,
    directory: bool,
) -> Result<()> {
    let Some((file, parent)) = folder.outside(target, directory) else {
        return Ok(());
    };
    let glob = paths::glob_in(&parent);
    let ask = Ask {
        permission: "external_directory".into(),
        patterns: vec![glob.clone()],
        always: vec![glob],
        metadata: json!({ "filepath": file, "parentDir": parent }),
    };
    Ok(host.ask(ask).await?)
}

async fn save<H: Host>(host: &H, file: &str, text: &str, bom: bool) -> Result<Option<String>> {
    files::write(file, &files::join_bom(text, bom))?;
    format(host, file, bom).await
}

async fn format<H: Host>(host: &H, file: &str, bom: bool) -> Result<Option<String>> {
    if !host.format(file).await {
        return Ok(None);
    }
    let formatted: Bom = files::read(file)?;
    if formatted.bom != bom {
        files::write(file, &files::join_bom(&formatted.text, bom))?;
    }
    Ok(Some(formatted.text))
}

fn edited<H: Host>(host: &H, file: &str) {
    host.publish("file.edited", json!({ "file": file }));
}

fn updated<H: Host>(host: &H, file: &str, event: &str) {
    let data = json!({ "file": file, "event": event });
    host.publish("file.watcher.updated", data);
}

const MAX_DIAGNOSTICS: usize = 20;

fn report(file: &str, issues: Option<&Value>) -> Option<String> {
    let issues = issues.and_then(Value::as_array)?.iter();
    let errors: Vec<_> = issues.filter(|issue| issue["severity"] == 1).collect();
    if errors.is_empty() {
        return None;
    }
    let position =
        |issue: &Value, key: &str| issue["range"]["start"][key].as_i64().unwrap_or_default() + 1;
    let mut lines: Vec<_> = errors
        .iter()
        .take(MAX_DIAGNOSTICS)
        .map(|issue| {
            format!(
                "ERROR [{}:{}] {}",
                position(issue, "line"),
                position(issue, "character"),
                issue["message"].as_str().unwrap_or_default()
            )
        })
        .collect();
    if errors.len() > MAX_DIAGNOSTICS {
        lines.push(format!("... and {} more", errors.len() - MAX_DIAGNOSTICS));
    }
    Some(format!(
        "<diagnostics file=\"{file}\">\n{}\n</diagnostics>",
        lines.join("\n")
    ))
}
