use std::fs;

use serde_json::{json, Map, Value};
use tenon_engine::diff::unified;
use tenon_engine::json::js_trim;
use tenon_engine::patch::{derive, parse, Hunk};

use super::args::{decode, need, text, Field, Kind};
use super::edit::{trim_diff, CONTEXT};
use super::files::{join_bom, read, remove, split_bom};
use super::paths::{relative, resolve, slashed, system_path, Folder};
use super::{
    allow_outside, ask_edit, edited, failed, report, save, updated, Host, Output, Result, ToolError,
};

const FIELDS: [Field; 1] = [need("patchText", Kind::Text)];

#[derive(Clone, Copy, PartialEq, Eq)]
enum Kinds {
    Add,
    Update,
    Delete,
    Move,
}

struct Change {
    file: String,
    text: String,
    kind: Kinds,
    moved: Option<String>,
    diff: String,
    additions: usize,
    deletions: usize,
    bom: bool,
}

impl Change {
    fn target(&self) -> &str {
        self.moved.as_deref().unwrap_or(&self.file)
    }
}

fn unverified(error: impl std::fmt::Display) -> ToolError {
    ToolError::Failed(format!("apply_patch verification failed: {error}"))
}

fn hunks(patch: &str) -> Result<Vec<Hunk>> {
    if patch.is_empty() {
        return failed("patchText is required");
    }
    let hunks = parse(patch, false).map_err(|error| unverified(format_args!("Error: {error}")))?;
    if hunks.is_empty() {
        let unix = patch.replace("\r\n", "\n").replace('\r', "\n");
        if js_trim(&unix) == "*** Begin Patch\n*** End Patch" {
            return failed("patch rejected: empty patch");
        }
        return Err(unverified("no hunks found"));
    }
    Ok(hunks)
}

async fn prepare<H: Host>(host: &H, folder: &Folder<'_>, hunk: Hunk) -> Result<Change> {
    let path = match &hunk {
        Hunk::Add { path, .. } | Hunk::Delete { path } | Hunk::Update { path, .. } => path,
    };
    let file = resolve(folder.directory, path);
    allow_outside(host, folder, &file, false).await?;
    match hunk {
        Hunk::Add { mut contents, .. } => {
            if !contents.is_empty() && !contents.ends_with('\n') {
                contents.push('\n');
            }
            let next = split_bom(&contents);
            let result = unified(&file, "", &next.text, CONTEXT);
            Ok(Change {
                diff: trim_diff(&result.patch),
                text: next.text,
                kind: Kinds::Add,
                moved: None,
                additions: result.additions as usize,
                deletions: result.deletions as usize,
                bom: next.bom,
                file,
            })
        }
        Hunk::Update { moved, chunks, .. } => {
            if !fs::metadata(&file).is_ok_and(|meta| !meta.is_dir()) {
                return Err(unverified(format_args!(
                    "Failed to read file to update: {file}"
                )));
            }
            let source = read(&file)?;
            let original = join_bom(&source.text, source.bom);
            let update = derive(&file, &chunks, &original, false)
                .map_err(|error| unverified(format_args!("Error: {error}")))?;
            let result = unified(&file, &source.text, &update.content, CONTEXT);
            let moved = moved
                .filter(|path| !path.is_empty())
                .map(|path| resolve(folder.directory, &path))
                .filter(|path| *path != file);
            if let Some(moved) = &moved {
                allow_outside(host, folder, moved, false).await?;
            }
            Ok(Change {
                diff: trim_diff(&result.patch),
                text: update.content,
                kind: if moved.is_some() {
                    Kinds::Move
                } else {
                    Kinds::Update
                },
                moved,
                additions: result.additions as usize,
                deletions: result.deletions as usize,
                bom: update.bom,
                file,
            })
        }
        Hunk::Delete { .. } => {
            let source = read(&file).map_err(unverified)?;
            Ok(Change {
                diff: trim_diff(&unified(&file, &source.text, "", CONTEXT).patch),
                text: String::new(),
                kind: Kinds::Delete,
                moved: None,
                additions: 0,
                deletions: source.text.split('\n').count(),
                bom: source.bom,
                file,
            })
        }
    }
}

fn describe(folder: &Folder, change: &Change) -> Value {
    let mut file = Map::new();
    let path = slashed(&relative(folder.worktree, change.target()));
    file.insert("filePath".into(), change.file.clone().into());
    file.insert("relativePath".into(), path.into());
    let kind = match change.kind {
        Kinds::Add => "add",
        Kinds::Update => "update",
        Kinds::Delete => "delete",
        Kinds::Move => "move",
    };
    file.insert("type".into(), kind.into());
    file.insert("patch".into(), change.diff.clone().into());
    file.insert("additions".into(), change.additions.into());
    file.insert("deletions".into(), change.deletions.into());
    if let Some(moved) = &change.moved {
        file.insert("movePath".into(), moved.clone().into());
    }
    file.into()
}

async fn apply<H: Host>(host: &H, changes: &[Change]) -> Result<()> {
    let mut updates = Vec::new();
    for change in changes {
        let target = change.target();
        if change.kind == Kinds::Delete {
            remove(&change.file)?;
            updates.push((change.file.as_str(), "unlink"));
            continue;
        }
        write_change(host, change).await?;
        if change.kind == Kinds::Move {
            updates.push((change.file.as_str(), "unlink"));
        }
        let added = change.kind != Kinds::Update;
        updates.push((target, if added { "add" } else { "change" }));
        edited(host, target);
    }
    for (file, event) in updates {
        updated(host, file, event);
    }
    Ok(())
}

async fn write_change<H: Host>(host: &H, change: &Change) -> Result<()> {
    if change.kind == Kinds::Move {
        let contents = join_bom(&change.text, change.bom);
        super::files::write(change.target(), &contents)?;
        remove(&change.file)?;
        if fs::metadata(change.target()).is_err() {
            super::files::write(change.target(), &contents)?;
        }
        super::format(host, change.target(), change.bom).await?;
        return Ok(());
    }
    save(host, &change.file, &change.text, change.bom).await?;
    Ok(())
}

pub async fn run<H: Host>(host: &H, folder: &Folder<'_>, args: Value) -> Result<Output> {
    let args = decode("apply_patch", args, &FIELDS)?;
    let mut changes = Vec::new();
    for hunk in hunks(text(&args, "patchText"))? {
        changes.push(prepare(host, folder, hunk).await?);
    }

    let diff: String = changes
        .iter()
        .map(|change| format!("{}\n", change.diff))
        .collect();
    let described: Vec<_> = changes
        .iter()
        .map(|change| describe(folder, change))
        .collect();
    let shown = |file: &str| slashed(&relative(folder.worktree, file));
    let paths: Vec<_> = changes.iter().map(|change| shown(&change.file)).collect();
    let metadata = json!({ "filepath": paths.join(", "), "diff": diff, "files": described });
    ask_edit(host, paths, metadata).await?;
    apply(host, &changes).await?;

    let kept = || changes.iter().filter(|change| change.kind != Kinds::Delete);
    for change in kept() {
        host.touch(change.target()).await;
    }
    let diagnostics = host.diagnostics().await;
    let summary = changes.iter().map(|change| match change.kind {
        Kinds::Add => format!("A {}", shown(&change.file)),
        Kinds::Delete => format!("D {}", shown(&change.file)),
        _ => format!("M {}", shown(change.target())),
    });
    let summary = summary.collect::<Vec<_>>().join("\n");
    let mut output = format!("Success. Updated the following files:\n{summary}");
    for change in kept() {
        let target = change.target();
        if let Some(block) = report(target, diagnostics.get(&system_path(target))) {
            let path = shown(target);
            output += &format!("\n\nLSP errors detected in {path}, please fix:\n{block}");
        }
    }
    Ok(Output {
        title: output.clone(),
        metadata: json!({ "diff": diff, "files": described, "diagnostics": diagnostics }),
        output,
        attachments: Vec::new(),
    })
}
