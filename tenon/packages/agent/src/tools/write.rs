use std::fs;

use serde_json::{json, Value};
use tenon_engine::diff::unified;

use super::args::{decode, need, text, Field, Kind};
use super::edit::{trim_diff, CONTEXT};
use super::paths::{from_directory, system_path, Folder};
use super::{allow_outside, ask_edit, edited, files, report, save, updated, Host, Output, Result};

const FIELDS: [Field; 2] = [need("content", Kind::Text), need("filePath", Kind::Text)];
const MAX_OTHER_FILES: usize = 5;

pub async fn run<H: Host>(host: &H, folder: &Folder<'_>, args: Value) -> Result<Output> {
    let args = decode("write", args, &FIELDS)?;
    let file = from_directory(folder.directory, text(&args, "filePath"));
    allow_outside(host, folder, &file, false).await?;

    let exists = fs::metadata(&file).is_ok();
    let old = if exists {
        files::read(&file)?
    } else {
        files::split_bom("")
    };
    let new = files::split_bom(text(&args, "content"));
    let diff = trim_diff(&unified(&file, &old.text, &new.text, CONTEXT).patch);
    let metadata = json!({ "filepath": file, "diff": diff });
    ask_edit(host, vec![folder.title(&file)], metadata).await?;

    save(host, &file, &new.text, old.bom || new.bom).await?;
    edited(host, &file);
    updated(host, &file, if exists { "change" } else { "add" });

    let mut output = "Wrote file successfully.".to_owned();
    host.touch(&file).await;
    let diagnostics = host.diagnostics().await;
    let own = system_path(&file);
    let mut others = 0;
    for (path, issues) in &diagnostics {
        if *path == own {
            if let Some(block) = report(&file, Some(issues)) {
                output += "\n\nLSP errors detected in this file, please fix:\n";
                output += &block;
            }
        } else if others < MAX_OTHER_FILES {
            if let Some(block) = report(path, Some(issues)) {
                others += 1;
                output += "\n\nLSP errors detected in other files:\n";
                output += &block;
            }
        }
    }
    Ok(Output {
        title: folder.title(&file),
        output,
        metadata: json!({ "diagnostics": diagnostics, "filepath": file, "exists": exists }),
        attachments: Vec::new(),
    })
}
