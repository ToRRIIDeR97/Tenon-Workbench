use std::fs;

use serde_json::{json, Value};
use tenon_engine::planner::store::resolve_directory;
use tenon_engine::search::matches;

use super::args::{decode, maybe, need, text, Field, Kind};
use super::files::unresolved;
use super::glob::given;
use super::paths::{from_directory, parent_of, resolve, Folder};
use super::{allow_outside, ask_any, failed, Host, Output, Result, ToolError};

const FIELDS: [Field; 3] = [
    need("pattern", Kind::Text),
    maybe("path", Kind::Text),
    maybe("include", Kind::Text),
];
const LIMIT: usize = 100;

fn is_folder(path: &str) -> bool {
    fs::metadata(path).is_ok_and(|meta| meta.is_dir())
}

pub async fn run<H: Host>(host: &H, folder: &Folder<'_>, args: Value) -> Result<Output> {
    let args = decode("grep", args, &FIELDS)?;
    let pattern = text(&args, "pattern");
    if pattern.is_empty() {
        return failed("pattern is required");
    }
    let metadata = given(&args, &["pattern", "path", "include"]);
    ask_any(host, "grep", pattern, metadata).await?;

    let path = args.get("path").and_then(Value::as_str);
    let requested = path.map_or_else(
        || folder.directory.to_owned(),
        |path| from_directory(folder.directory, path),
    );
    let whole = is_folder(&requested);
    allow_outside(host, folder, &requested, whole).await?;

    let plain = resolve(&requested, "");
    let search =
        resolve_directory(&plain).map_err(|error| ToolError::Failed(unresolved(&error, &plain)))?;
    let search = search.to_string_lossy();
    let cwd = if is_folder(&search) {
        search.into_owned()
    } else {
        parent_of(&search)
    };
    let include = args.get("include").and_then(Value::as_str);
    let found = matches(&cwd, pattern, include, LIMIT).map_err(ToolError::Failed)?;
    if found.is_empty() {
        return Ok(Output {
            title: pattern.to_owned(),
            metadata: json!({ "matches": 0, "truncated": false }),
            output: "No files found".into(),
            attachments: Vec::new(),
        });
    }

    let truncated = found.len() == LIMIT;
    let more = if truncated {
        " (more matches available)"
    } else {
        ""
    };
    let mut lines = vec![format!("Found {} matches{more}", found.len())];
    let base = if whole {
        requested
    } else {
        parent_of(&requested)
    };
    let mut current = "";
    for item in &found {
        if current != item.path {
            if !current.is_empty() {
                lines.push(String::new());
            }
            current = &item.path;
            lines.push(format!("{}:", resolve(&base, current)));
        }
        lines.push(format!("  Line {}: {}", item.line, item.text));
    }
    if truncated {
        lines.push(String::new());
        lines.push("(Results truncated. Consider using a more specific path or pattern.)".into());
    }
    Ok(Output {
        title: pattern.to_owned(),
        metadata: json!({ "matches": found.len(), "truncated": truncated }),
        output: lines.join("\n"),
        attachments: Vec::new(),
    })
}
