use std::collections::HashMap;
use std::fs;
use std::path::PathBuf;
use std::sync::{Arc, Mutex, OnceLock, PoisonError};

use serde_json::{json, Value};
use tenon_engine::diff::unified;
use tenon_engine::edit::replace;
use tenon_engine::json::is_js_space;
use tenon_engine::planner::store::resolve_directory;

use super::args::{decode, maybe, need, text, Field, Kind};
use super::files::{self, split_bom};
use super::paths::{from_directory, resolve, system_path, Folder};
use super::{
    allow_outside, ask_edit, edited, failed, report, save, updated, Host, Output, Result, ToolError,
};

pub const CONTEXT: u32 = 4;

const FIELDS: [Field; 4] = [
    need("filePath", Kind::Text),
    need("oldString", Kind::Text),
    need("newString", Kind::Text),
    maybe("replaceAll", Kind::Flag),
];

type Locks = Mutex<HashMap<PathBuf, Arc<tokio::sync::Mutex<()>>>>;

fn lock(file: &str) -> Result<Arc<tokio::sync::Mutex<()>>> {
    static LOCKS: OnceLock<Locks> = OnceLock::new();
    let file = resolve(file, "");
    let path = resolve_directory(&file)
        .map_err(|error| ToolError::Failed(files::unresolved(&error, &file)))?;
    let locks = LOCKS.get_or_init(Locks::default).lock();
    let mut locks = locks.unwrap_or_else(PoisonError::into_inner);
    locks.retain(|_, lock| Arc::strong_count(lock) > 1);
    Ok(locks.entry(path).or_default().clone())
}

fn is_content(line: &str) -> bool {
    line.starts_with(['+', '-', ' ']) && !line.starts_with("---") && !line.starts_with("+++")
}

pub fn trim_diff(diff: &str) -> String {
    let indent = |line: &str| line[1..].chars().take_while(|c| is_js_space(*c)).count();
    let shared = diff
        .split('\n')
        .filter(|line| is_content(line) && !line[1..].chars().all(is_js_space))
        .map(indent)
        .min();
    let Some(shared) = shared.filter(|shared| *shared > 0) else {
        return diff.to_owned();
    };
    let lines = diff.split('\n').map(|line| {
        if !is_content(line) {
            return line.to_owned();
        }
        let rest = line[1..].chars().skip(shared);
        line.chars().take(1).chain(rest).collect()
    });
    lines.collect::<Vec<_>>().join("\n")
}

struct Change {
    old: String,
    new: String,
}

fn unix(text: &str) -> String {
    text.replace("\r\n", "\n")
}

async fn create<H: Host>(host: &H, folder: &Folder<'_>, file: &str, new: &str) -> Result<Change> {
    if fs::metadata(file).is_ok() {
        return failed("oldString cannot be empty when editing an existing file. Provide the exact text to replace, or use write for an intentional full-file replacement.");
    }
    let new = split_bom(new);
    let diff = trim_diff(&unified(file, "", &new.text, CONTEXT).patch);
    let metadata = json!({ "filepath": file, "diff": diff });
    ask_edit(host, vec![folder.title(file)], metadata).await?;
    let formatted = save(host, file, &new.text, new.bom).await?;
    edited(host, file);
    updated(host, file, "add");
    Ok(Change {
        old: String::new(),
        new: formatted.unwrap_or(new.text),
    })
}

async fn change<H: Host>(
    host: &H,
    folder: &Folder<'_>,
    file: &str,
    [old, new]: [&str; 2],
    all: bool,
) -> Result<Change> {
    match fs::metadata(file) {
        Err(_) => return failed(format!("File {file} not found")),
        Ok(meta) if meta.is_dir() => {
            return failed(format!("Path is a directory, not a file: {file}"))
        }
        Ok(_) => {}
    }
    let source = files::read(file)?;
    let windows = source.text.contains("\r\n");
    let ending = |text: &str| {
        let text = unix(text);
        if windows {
            text.replace('\n', "\r\n")
        } else {
            text
        }
    };
    let next = replace(&source.text, &ending(old), &ending(new), all).map_err(ToolError::Failed)?;
    let next = split_bom(&next);
    let patch = unified(file, &unix(&source.text), &unix(&next.text), CONTEXT).patch;
    let metadata = json!({ "filepath": file, "diff": trim_diff(&patch) });
    ask_edit(host, vec![folder.title(file)], metadata).await?;
    let formatted = save(host, file, &next.text, source.bom || next.bom).await?;
    edited(host, file);
    updated(host, file, "change");
    Ok(Change {
        old: unix(&source.text),
        new: unix(&formatted.unwrap_or(next.text)),
    })
}

pub async fn run<H: Host>(host: &H, folder: &Folder<'_>, args: Value) -> Result<Output> {
    let args = decode("edit", args, &FIELDS)?;
    let (old, new) = (text(&args, "oldString"), text(&args, "newString"));
    if text(&args, "filePath").is_empty() {
        return failed("filePath is required");
    }
    if old == new {
        return failed("No changes to apply: oldString and newString are identical.");
    }
    let file = from_directory(folder.directory, text(&args, "filePath"));
    allow_outside(host, folder, &file, false).await?;

    let lock = lock(&file)?;
    let guard = lock.lock().await;
    let changed = if old.is_empty() {
        create(host, folder, &file, new).await?
    } else {
        let all = args.get("replaceAll") == Some(&Value::Bool(true));
        change(host, folder, &file, [old, new], all).await?
    };
    drop(guard);

    let result = unified(&file, &changed.old, &changed.new, CONTEXT);
    let diff = trim_diff(&result.patch);
    let filediff = json!({
        "file": file,
        "patch": diff,
        "additions": result.additions,
        "deletions": result.deletions,
    });
    host.progress(
        None,
        json!({ "diff": diff, "filediff": filediff, "diagnostics": {} }),
    )
    .await;

    let mut output = "Edit applied successfully.".to_owned();
    host.touch(&file).await;
    let diagnostics = host.diagnostics().await;
    if let Some(block) = report(&file, diagnostics.get(&system_path(&file))) {
        output += "\n\nLSP errors detected in this file, please fix:\n";
        output += &block;
    }
    Ok(Output {
        title: folder.title(&file),
        output,
        metadata: json!({ "diagnostics": diagnostics, "diff": diff, "filediff": filediff }),
        attachments: Vec::new(),
    })
}
