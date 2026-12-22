use std::fs;
use std::path::Path;
use std::time::{Duration, SystemTime};

use serde_json::Value;
use tenon_engine::truncate::cut;

use super::{files, Output, ToolError};
use crate::ids;

pub const MAX_LINES: f64 = 2000.0;
pub const MAX_BYTES: f64 = 50.0 * 1024.0;
const RETENTION: Duration = Duration::from_secs(7 * 24 * 60 * 60);

#[derive(Clone, Copy, Debug)]
pub struct Limits<'a> {
    pub folder: &'a Path,
    pub max_lines: f64,
    pub max_bytes: f64,
    pub can_delegate: bool,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Keep {
    Start,
    End,
}

pub struct Shortened {
    pub content: String,
    pub file: Option<String>,
}

pub fn shorten(text: &str, limits: &Limits, keep: Keep) -> Result<Shortened, ToolError> {
    let tail = keep == Keep::End;
    let Some(cut) = cut(text, limits.max_lines, limits.max_bytes, tail) else {
        return Ok(Shortened {
            content: text.to_owned(),
            file: None,
        });
    };
    let file = limits.folder.join(ids::ascending("tool"));
    let file = file.to_string_lossy().into_owned();
    files::write(&file, text)?;
    let advice = if limits.can_delegate {
        "Use the Task tool to have explore agent process this file with Grep and Read (with offset/limit). Do NOT read the full file yourself - delegate to save context."
    } else {
        "Use Grep to search the full content or Read with offset/limit to view specific sections."
    };
    let unit = if cut.bytes { "bytes" } else { "lines" };
    let note = format!(
        "...{} {unit} truncated...\n\nThe tool call succeeded but the output was truncated. Full output saved to: {file}\n{advice}",
        cut.removed
    );
    Ok(Shortened {
        content: if tail {
            format!("{note}\n\n{}", cut.preview)
        } else {
            format!("{}\n\n{note}", cut.preview)
        },
        file: Some(file),
    })
}

pub fn finish(mut output: Output, limits: &Limits) -> Result<Output, ToolError> {
    let Value::Object(metadata) = &mut output.metadata else {
        return Ok(output);
    };
    if metadata.contains_key("truncated") {
        return Ok(output);
    }
    let shortened = shorten(&output.output, limits, Keep::Start)?;
    metadata.insert("truncated".into(), shortened.file.is_some().into());
    if let Some(file) = shortened.file {
        metadata.insert("outputPath".into(), file.into());
    }
    output.output = shortened.content;
    Ok(output)
}

pub fn clean_up(folder: &Path, now: SystemTime) {
    let Some(cutoff) = now.checked_sub(RETENTION) else {
        return;
    };
    for entry in fs::read_dir(folder).into_iter().flatten().flatten() {
        let old = fs::metadata(entry.path())
            .and_then(|meta| meta.modified())
            .is_ok_and(|time| time < cutoff);
        if old && entry.file_name().to_string_lossy().starts_with("tool_") {
            let _ = fs::remove_file(entry.path());
        }
    }
}
