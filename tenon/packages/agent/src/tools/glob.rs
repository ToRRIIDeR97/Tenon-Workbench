use std::fs;

use serde_json::{json, Map, Value};
use tenon_engine::search::files;

use super::args::{decode, maybe, need, text, Field, Kind};
use super::paths::{resolve, Folder};
use super::{allow_outside, ask_any, failed, Host, Output, Result};

const FIELDS: [Field; 2] = [need("pattern", Kind::Text), maybe("path", Kind::Text)];
const LIMIT: usize = 100;

pub(super) fn given(args: &Map<String, Value>, names: &[&str]) -> Value {
    let named = names
        .iter()
        .filter_map(|name| Some(((*name).to_owned(), args.get(*name)?.clone())));
    Value::Object(named.collect())
}

pub async fn run<H: Host>(host: &H, folder: &Folder<'_>, args: Value) -> Result<Output> {
    let args = decode("glob", args, &FIELDS)?;
    let pattern = text(&args, "pattern");
    ask_any(host, "glob", pattern, given(&args, &["pattern", "path"])).await?;

    let base = args
        .get("path")
        .and_then(Value::as_str)
        .unwrap_or(folder.directory);
    let search = if std::path::Path::new(base).is_absolute() {
        base.to_owned()
    } else {
        resolve(folder.directory, base)
    };
    if fs::metadata(&search).is_ok_and(|meta| meta.is_file()) {
        return failed(format!("glob path must be a directory: {search}"));
    }
    allow_outside(host, folder, &search, true).await?;

    let found = files(&search, pattern, LIMIT);
    let truncated = found.len() == LIMIT;
    let mut lines: Vec<_> = found.iter().map(|file| resolve(&search, file)).collect();
    if lines.is_empty() {
        lines.push("No files found".into());
    }
    if truncated {
        lines.push(String::new());
        lines.push(format!("(Results are truncated: showing first {LIMIT} results. Consider using a more specific path or pattern.)"));
    }
    Ok(Output {
        title: folder.title(&search),
        metadata: json!({ "count": found.len(), "truncated": truncated }),
        output: lines.join("\n"),
        attachments: Vec::new(),
    })
}
