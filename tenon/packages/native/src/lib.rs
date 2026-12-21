mod diff;
mod files;
mod grep;
mod frontmatter;
mod process;
mod search;
mod vault;
mod wiki;

use std::collections::HashMap;

use napi::bindgen_prelude::{AsyncTask, Buffer};
use napi::{Env, JsObject, Task};
use napi_derive::napi;

pub use diff::{DiffBatchResult, DiffItem, DiffResult};
pub use search::{FuzzyHit, WorkspaceIndex};

#[napi]
pub fn planner_calendar_decode(source: String) -> napi::Result<String> {
    tenon_engine::planner::calendar::decode(&source)
        .map_err(|error| napi::Error::from_reason(error.0))
}

#[napi]
pub fn planner_calendar_encode(
    events: String,
    tasks: String,
    revision: String,
) -> napi::Result<String> {
    tenon_engine::planner::calendar::encode(&events, &tasks, &revision)
        .map_err(|error| napi::Error::from_reason(error.0))
}

#[napi]
pub fn usage_summarize(input: String) -> napi::Result<String> {
    tenon_engine::usage::summarize_json(&input).map_err(napi::Error::from_reason)
}

#[napi]
pub fn edit_replace(
    content: String,
    old: String,
    new: String,
    all: bool,
) -> napi::Result<String> {
    tenon_engine::edit::replace(&content, &old, &new, all).map_err(napi::Error::from_reason)
}

#[napi(object)]
pub struct TruncateCut {
    pub preview: String,
    pub removed: f64,
    pub bytes: bool,
}

#[napi]
pub fn truncate_cut(text: String, max_lines: f64, max_bytes: f64, tail: bool) -> Option<TruncateCut> {
    tenon_engine::truncate::cut(&text, max_lines, max_bytes, tail).map(|cut| TruncateCut {
        preview: cut.preview,
        removed: cut.removed as f64,
        bytes: cut.bytes,
    })
}

#[napi(object)]
pub struct VcsPatchChunks {
    pub files: Vec<Option<String>>,
    pub starts: Vec<f64>,
}

#[napi]
pub fn vcs_split_patch(stdout: Buffer, truncated: bool) -> VcsPatchChunks {
    let text = std::str::from_utf8(&stdout).map_or_else(|_| String::from_utf8_lossy(&stdout), std::borrow::Cow::Borrowed);
    let chunks = tenon_engine::vcs::split_patch(&text, truncated);
    let mut starts = Vec::with_capacity(chunks.len() + 1);
    let mut offset = 0usize;
    let mut units = 0usize;
    for chunk in &chunks {
        let start = chunk.patch.as_ptr() as usize - text.as_ptr() as usize;
        units += tenon_engine::vcs::utf16_len(&text.as_bytes()[offset..start]);
        starts.push(units as f64);
        units += tenon_engine::vcs::utf16_len(chunk.patch.as_bytes());
        offset = start + chunk.patch.len();
    }
    starts.push(units as f64);
    VcsPatchChunks { files: chunks.into_iter().map(|chunk| chunk.file).collect(), starts }
}

#[napi]
pub fn shell_tail(text: String, max_lines: f64, max_bytes: f64) -> Option<String> {
    tenon_engine::truncate::shell_tail(&text, max_lines, max_bytes)
}

#[napi]
pub fn wildcard_match(input: String, pattern: String) -> bool {
    tenon_engine::wildcard::matches(&input, &pattern, cfg!(windows))
}

#[napi]
pub fn permission_last_rule(permission: String, pattern: String, permissions: Vec<String>, patterns: Vec<String>) -> i32 {
    tenon_engine::wildcard::last_rule(&permission, &pattern, &permissions, &patterns, cfg!(windows))
        .map_or(-1, |index| index as i32)
}

#[napi]
pub fn patch_parse(text: String, strict: bool) -> napi::Result<String> {
    tenon_engine::patch::parse(&text, strict)
        .map(|hunks| tenon_engine::patch::hunks_json(&hunks, strict))
        .map_err(napi::Error::from_reason)
}

#[napi(object)]
pub struct PatchUpdate {
    pub content: String,
    pub bom: bool,
    pub unified_diff: String,
}

#[napi]
pub fn patch_derive(
    path: String,
    chunks: String,
    original: String,
    strict: bool,
) -> napi::Result<PatchUpdate> {
    let chunks = tenon_engine::patch::chunks(&chunks).map_err(napi::Error::from_reason)?;
    tenon_engine::patch::derive(&path, &chunks, &original, strict)
        .map(|update| PatchUpdate {
            content: update.content,
            bom: update.bom,
            unified_diff: update.diff,
        })
        .map_err(napi::Error::from_reason)
}

#[napi(object)]
pub struct CalendarRead {
    pub snapshot: String,
    pub migrated: bool,
    pub moved_aside: Option<String>,
}

#[napi(object)]
pub struct CalendarSaved {
    pub snapshot: String,
    pub touched: Option<Vec<String>>,
    pub migrated: bool,
    pub moved_aside: Option<String>,
}

fn store_error(error: tenon_engine::planner::store::StoreError) -> napi::Error {
    napi::Error::from_reason(error.code())
}

#[napi]
pub fn planner_calendar_read(directory: String) -> napi::Result<CalendarRead> {
    let read = tenon_engine::planner::store::read(std::path::Path::new(&directory))
        .map_err(store_error)?;
    Ok(CalendarRead {
        snapshot: read.snapshot,
        migrated: read.notes.migrated,
        moved_aside: read.notes.moved_aside.map(str::to_owned),
    })
}

#[napi(object)]
pub struct CalendarSearch {
    pub result: String,
    pub migrated: bool,
    pub moved_aside: Option<String>,
}

#[napi]
pub fn planner_calendar_search(
    directory: String,
    needle: String,
    limit: u32,
) -> napi::Result<CalendarSearch> {
    let (result, notes) = tenon_engine::planner::store::search(
        std::path::Path::new(&directory),
        &needle,
        limit as usize,
    )
    .map_err(store_error)?;
    Ok(CalendarSearch {
        result,
        migrated: notes.migrated,
        moved_aside: notes.moved_aside.map(str::to_owned),
    })
}

#[napi]
pub fn planner_calendar_save(
    directory: String,
    events: String,
    tasks: String,
    expected_revision: Option<String>,
    revision: String,
) -> napi::Result<CalendarSaved> {
    let saved = tenon_engine::planner::store::save_lists(
        std::path::Path::new(&directory),
        &events,
        &tasks,
        expected_revision.as_deref(),
        &revision,
    )
    .map_err(store_error)?;
    Ok(CalendarSaved {
        snapshot: saved.snapshot,
        touched: saved.touched,
        migrated: saved.notes.migrated,
        moved_aside: saved.notes.moved_aside.map(str::to_owned),
    })
}

#[napi]
pub fn planner_calendar_real_date(value: String) -> bool {
    tenon_engine::time::is_real_date(&value)
}

#[napi]
pub fn diff_unified(
    file_name: String,
    old_text: String,
    new_text: String,
    context_lines: u32,
) -> DiffResult {
    diff::unified(&file_name, &old_text, &new_text, context_lines)
}

#[napi]
pub fn diff_batch(items: Vec<DiffItem>) -> Vec<DiffBatchResult> {
    items
        .into_iter()
        .map(|item| {
            let result = diff::unified(
                &item.file_name,
                &item.old_text,
                &item.new_text,
                item.context_lines,
            );
            DiffBatchResult {
                file_name: item.file_name,
                patch: result.patch,
                additions: result.additions,
                deletions: result.deletions,
            }
        })
        .collect()
}

#[napi(object)]
pub struct ReadLines {
    pub raw: Vec<String>,
    pub count: f64,
    pub cut: bool,
    pub more: bool,
}

pub struct ReadLinesTask {
    path: String,
    offset: f64,
    limit: f64,
}

impl Task for ReadLinesTask {
    type Output = tenon_engine::read::Lines;
    type JsValue = ReadLines;

    fn compute(&mut self) -> napi::Result<Self::Output> {
        tenon_engine::read::read_file(&self.path, self.offset as usize, self.limit as usize)
            .map_err(|error| napi::Error::from_reason(error.to_string()))
    }

    fn resolve(&mut self, _env: Env, output: Self::Output) -> napi::Result<Self::JsValue> {
        Ok(ReadLines {
            raw: output.raw,
            count: output.count as f64,
            cut: output.cut,
            more: output.more,
        })
    }
}

#[napi]
pub fn read_lines(path: String, offset: f64, limit: f64) -> AsyncTask<ReadLinesTask> {
    AsyncTask::new(ReadLinesTask { path, offset, limit })
}

#[napi(object)]
pub struct ReadPage {
    pub content: String,
    pub lines: f64,
    pub next: Option<f64>,
    pub failure: Option<String>,
}

pub struct ReadPageTask {
    path: String,
    first: f64,
    offset: f64,
    limit: f64,
}

impl Task for ReadPageTask {
    type Output = Result<tenon_engine::read_page::Page, tenon_engine::read_page::Stop>;
    type JsValue = ReadPage;

    fn compute(&mut self) -> napi::Result<Self::Output> {
        tenon_engine::read_page::read_file(&self.path, self.first as usize, self.offset as usize, self.limit as usize)
            .map_err(|error| napi::Error::from_reason(error.to_string()))
    }

    fn resolve(&mut self, _env: Env, output: Self::Output) -> napi::Result<Self::JsValue> {
        Ok(match output {
            Ok(page) => ReadPage {
                content: page.content,
                lines: page.lines as f64,
                next: page.next.map(|next| next as f64),
                failure: None,
            },
            Err(stop) => ReadPage {
                content: String::new(),
                lines: 0.0,
                next: None,
                failure: Some(
                    match stop {
                        tenon_engine::read_page::Stop::Binary => "binary",
                        tenon_engine::read_page::Stop::Malformed => "malformed",
                    }
                    .to_string(),
                ),
            },
        })
    }
}

#[napi]
pub fn read_page(path: String, first: f64, offset: f64, limit: f64) -> AsyncTask<ReadPageTask> {
    AsyncTask::new(ReadPageTask { path, first, offset, limit })
}

pub struct IndexWorkspaceTask {
    base_path: String,
    limit: Option<u32>,
}

impl Task for IndexWorkspaceTask {
    type Output = WorkspaceIndex;
    type JsValue = WorkspaceIndex;

    fn compute(&mut self) -> napi::Result<Self::Output> {
        Ok(search::index_workspace(&self.base_path, self.limit))
    }

    fn resolve(&mut self, _env: Env, output: Self::Output) -> napi::Result<Self::JsValue> {
        Ok(output)
    }
}

#[napi(ts_return_type = "Promise<WorkspaceIndex>")]
pub fn index_workspace(base_path: String, limit: Option<u32>) -> AsyncTask<IndexWorkspaceTask> {
    AsyncTask::new(IndexWorkspaceTask { base_path, limit })
}

#[napi]
pub fn fuzzy_filter(query: String, candidates: Vec<String>, limit: Option<u32>) -> Vec<FuzzyHit> {
    search::fuzzy_filter(&query, candidates, limit)
}

#[napi(object)]
pub struct ProcessOptions {
    pub cwd: Option<String>,
    pub env: Option<HashMap<String, String>>,
    pub stdin: Option<Buffer>,
}

#[napi(object)]
pub struct ProcessResult {
    pub code: i32,
    pub stdout: Buffer,
    pub stderr: Buffer,
}

#[napi(ts_return_type = "Promise<ProcessResult>")]
pub fn run_process(
    env: Env,
    command: String,
    args: Vec<String>,
    options: Option<ProcessOptions>,
) -> napi::Result<JsObject> {
    let options = options.unwrap_or(ProcessOptions {
        cwd: None,
        env: None,
        stdin: None,
    });
    let request = process::Request {
        command,
        args,
        cwd: options.cwd,
        env: options.env,
        stdin: options.stdin.map(|bytes| bytes.to_vec()),
    };
    let (deferred, promise) = env.create_deferred()?;
    std::thread::spawn(move || match process::run(request) {
        Ok(output) => deferred.resolve(move |_| {
            Ok(ProcessResult {
                code: output.code,
                stdout: output.stdout.into(),
                stderr: output.stderr.into(),
            })
        }),
        Err(error) => deferred.reject(napi::Error::from_reason(error.to_string())),
    });
    Ok(promise)
}
