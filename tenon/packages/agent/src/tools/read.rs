use std::fs;
use std::path::Path;

use serde_json::{json, Value};
use tenon_engine::collate;
use tenon_engine::planner::image::base64_encode;
use tenon_engine::read::read_file;

use super::args::{count, decode, maybe, need, text, Field, Kind};
use super::paths::{parent_of, resolve, system_path, Folder};
use super::{allow_outside, ask_any, failed, files, Attachment, Host, Output, Result, ToolError};

const FIELDS: [Field; 3] = [
    need("filePath", Kind::Text),
    maybe("offset", Kind::AtLeast(0)),
    maybe("limit", Kind::AtLeast(0)),
];
const DEFAULT_LIMIT: usize = 2000;
const SAMPLE_BYTES: u64 = 4096;
const PREVIEW_LINES: usize = 20;
const MAX_MEDIA_BYTES: u64 = 20 * 1024 * 1024;
const BINARY: [&str; 28] = [
    "zip", "tar", "gz", "exe", "dll", "so", "class", "jar", "war", "7z", "doc", "docx", "xls",
    "xlsx", "ppt", "pptx", "odt", "ods", "odp", "bin", "dat", "obj", "o", "a", "lib", "wasm",
    "pyc", "pyo",
];

#[derive(Clone, Copy)]
struct Range {
    offset: usize,
    limit: usize,
}

fn missing(file: &str) -> ToolError {
    let base = Path::new(file).file_name().unwrap_or_default();
    let base = base.to_string_lossy().to_lowercase();
    let folder = parent_of(file);
    let mut similar: Vec<_> = files::entries(&folder)
        .unwrap_or_default()
        .iter()
        .map(|entry| entry.file_name().to_string_lossy().into_owned())
        .filter(|name| {
            let name = name.to_lowercase();
            name.contains(&base) || base.contains(&name)
        })
        .map(|name| resolve(&folder, &name))
        .collect();
    similar.sort_unstable();
    similar.truncate(3);
    ToolError::Failed(if similar.is_empty() {
        format!("File not found: {file}")
    } else {
        format!(
            "File not found: {file}\n\nDid you mean one of these?\n{}",
            similar.join("\n")
        )
    })
}

fn list(folder: &str) -> Result<Vec<String>> {
    let mut names: Vec<_> = files::entries(folder)?
        .iter()
        .map(|entry| {
            let name = entry.file_name().to_string_lossy().into_owned();
            let is_folder = entry.file_type().is_ok_and(|kind| {
                kind.is_dir()
                    || (kind.is_symlink()
                        && fs::metadata(entry.path()).is_ok_and(|meta| meta.is_dir()))
            });
            if is_folder {
                name + "/"
            } else {
                name
            }
        })
        .collect();
    names.sort_by(|left, right| collate::compare_str(left, right));
    Ok(names)
}

fn read_folder(title: String, file: &str, range: Range) -> Result<Output> {
    let names = list(file)?;
    let start = range.offset - 1;
    let shown: Vec<_> = names.iter().skip(start).take(range.limit).collect();
    let truncated = start + shown.len() < names.len();
    let entries = shown.iter().map(|name| name.as_str()).collect::<Vec<_>>();
    let note = if truncated {
        format!(
            "(Showing {} of {} entries. Use 'offset' parameter to read beyond entry {})",
            shown.len(),
            names.len(),
            range.offset + shown.len()
        )
    } else {
        format!("({} entries)", names.len())
    };
    Ok(Output {
        title,
        output: format!(
            "<path>{file}</path>\n<type>directory</type>\n<entries>\n{}\n\n{note}\n</entries>",
            entries.join("\n")
        ),
        metadata: json!({
            "preview": entries[..entries.len().min(PREVIEW_LINES)].join("\n"),
            "truncated": truncated,
            "loaded": [],
            "display": {
                "type": "directory",
                "path": file,
                "entries": entries,
                "offset": range.offset,
                "totalEntries": names.len(),
                "truncated": truncated,
            },
        }),
        attachments: Vec::new(),
    })
}

fn extension(file: &str) -> String {
    let extension = Path::new(file).extension().unwrap_or_default();
    extension.to_string_lossy().to_lowercase()
}

fn media_type(sample: &[u8], file: &str) -> Option<&'static str> {
    if sample.starts_with(b"\x89PNG\r\n\x1a\n") {
        return Some("image/png");
    }
    if sample.starts_with(b"\xff\xd8\xff") {
        return Some("image/jpeg");
    }
    if sample.starts_with(b"GIF8") {
        return Some("image/gif");
    }
    if sample.starts_with(b"BM") {
        return None;
    }
    if sample.starts_with(b"%PDF-") {
        return Some("application/pdf");
    }
    if sample.starts_with(b"RIFF") && sample.get(8..12) == Some(b"WEBP") {
        return Some("image/webp");
    }
    match extension(file).as_str() {
        "png" => Some("image/png"),
        "jpg" | "jpeg" | "jpe" => Some("image/jpeg"),
        "gif" => Some("image/gif"),
        "webp" => Some("image/webp"),
        "pdf" => Some("application/pdf"),
        _ => None,
    }
}

fn is_binary(sample: &[u8], file: &str) -> bool {
    if BINARY.contains(&extension(file).as_str()) || sample.contains(&0) {
        return true;
    }
    let odd = sample
        .iter()
        .filter(|byte| matches!(byte, 0..=8 | 14..=31))
        .count();
    odd as f64 > sample.len() as f64 * 0.3
}

fn read_media(
    title: String,
    file: &str,
    mime: &'static str,
    size: u64,
    loaded: &[String],
) -> Result<Output> {
    if size > MAX_MEDIA_BYTES {
        return failed(format!(
            "File is too large to attach (limit {} MB): {file}",
            MAX_MEDIA_BYTES / 1024 / 1024
        ));
    }
    let bytes = files::read_bytes(file)?;
    let message = if mime == "application/pdf" {
        "PDF read successfully"
    } else {
        "Image read successfully"
    };
    Ok(Output {
        title,
        output: message.into(),
        metadata: json!({ "preview": message, "truncated": false, "loaded": loaded }),
        attachments: vec![Attachment {
            mime: mime.into(),
            url: format!("data:{mime};base64,{}", base64_encode(&bytes)),
        }],
    })
}

pub async fn run<H: Host>(host: &H, folder: &Folder<'_>, args: Value) -> Result<Output> {
    let args = decode("read", args, &FIELDS)?;
    let range = Range {
        offset: count(&args, "offset").unwrap_or_default().max(1),
        limit: count(&args, "limit").unwrap_or(DEFAULT_LIMIT),
    };
    let path = text(&args, "filePath");
    let file = system_path(&if Path::new(path).is_absolute() {
        path.to_owned()
    } else {
        resolve(folder.directory, path)
    });
    let title = folder.title(&file);

    let found = files::stat(&file)?;
    let is_folder = found.as_ref().is_some_and(fs::Metadata::is_dir);
    allow_outside(host, folder, &file, is_folder).await?;
    ask_any(host, "read", &title, json!({})).await?;
    let Some(found) = found else {
        return Err(missing(&file));
    };
    if is_folder {
        return read_folder(title, &file, range);
    }

    let instructions = host.nearby_instructions(&file).await;
    let loaded: Vec<_> = instructions.iter().map(|item| item.path.clone()).collect();
    let sample = files::read_start(&file, SAMPLE_BYTES)?;
    if let Some(mime) = media_type(&sample, &file) {
        return read_media(title, &file, mime, found.len(), &loaded);
    }
    if is_binary(&sample, &file) {
        return failed(format!("Cannot read binary file: {file}"));
    }

    let lines = read_file(&file, range.offset, range.limit)
        .map_err(|error| ToolError::Failed(error.to_string()))?;
    if lines.count < range.offset && !(lines.count == 0 && range.offset == 1) {
        return failed(format!(
            "Offset {} is out of range for this file ({} lines)",
            range.offset, lines.count
        ));
    }
    let numbered = lines.raw.iter().enumerate();
    let numbered: Vec<_> = numbered
        .map(|(at, line)| format!("{}: {line}", at + range.offset))
        .collect();
    let next = range.offset + lines.raw.len();
    let last = next - 1;
    let note = if lines.cut {
        format!(
            "(Output capped at 50 KB. Showing lines {}-{last}. Use offset={next} to continue.)",
            range.offset
        )
    } else if lines.more {
        format!(
            "(Showing lines {}-{last} of {}. Use offset={next} to continue.)",
            range.offset, lines.count
        )
    } else {
        format!("(End of file - total {} lines)", lines.count)
    };
    let mut output = format!(
        "<path>{file}</path>\n<type>file</type>\n<content>\n{}\n\n{note}\n</content>",
        numbered.join("\n")
    );
    host.warm(&file);
    if !instructions.is_empty() {
        let texts = instructions
            .iter()
            .map(|item| format!("Instructions from: {}\n{}", item.path, item.content));
        let texts = texts.collect::<Vec<_>>().join("\n\n");
        output += &format!("\n\n<system-reminder>\n{texts}\n</system-reminder>");
    }
    let truncated = lines.more || lines.cut;
    Ok(Output {
        title,
        output,
        metadata: json!({
            "preview": lines.raw[..lines.raw.len().min(PREVIEW_LINES)].join("\n"),
            "truncated": truncated,
            "loaded": loaded,
            "display": {
                "type": "file",
                "path": file,
                "text": lines.raw.join("\n"),
                "lineStart": range.offset,
                "lineEnd": last,
                "totalLines": lines.count,
                "truncated": truncated,
            },
        }),
        attachments: Vec::new(),
    })
}
