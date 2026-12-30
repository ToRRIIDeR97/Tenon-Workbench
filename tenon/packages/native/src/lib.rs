mod diff;
mod presence;
mod process;
mod search;

use std::collections::HashMap;

use napi::bindgen_prelude::{AsyncTask, Buffer};
use napi::{Env, JsObject, Task};
use napi_derive::napi;

pub use diff::{DiffBatchResult, DiffItem, DiffResult};
pub use presence::ForegroundWindow;
pub use search::{FuzzyHit, WorkspaceIndex};

#[napi]
pub fn foreground_window() -> Option<ForegroundWindow> {
    presence::foreground()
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

pub struct FuzzyFilterTask {
    query: String,
    candidates: Vec<String>,
    limit: Option<u32>,
}

impl Task for FuzzyFilterTask {
    type Output = Vec<FuzzyHit>;
    type JsValue = Vec<FuzzyHit>;

    fn compute(&mut self) -> napi::Result<Self::Output> {
        let candidates = std::mem::take(&mut self.candidates);
        Ok(search::fuzzy_filter(&self.query, candidates, self.limit))
    }

    fn resolve(&mut self, _env: Env, output: Self::Output) -> napi::Result<Self::JsValue> {
        Ok(output)
    }
}

#[napi(ts_return_type = "Promise<Array<FuzzyHit>>")]
pub fn fuzzy_filter_async(
    query: String,
    candidates: Vec<String>,
    limit: Option<u32>,
) -> AsyncTask<FuzzyFilterTask> {
    AsyncTask::new(FuzzyFilterTask {
        query,
        candidates,
        limit,
    })
}

#[napi(object)]
pub struct ProcessOptions {
    pub cwd: Option<String>,
    pub env: Option<HashMap<String, String>>,
    pub stdin: Option<Buffer>,
    pub max_output_bytes: Option<u32>,
    pub timeout_ms: Option<u32>,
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
        max_output_bytes: None,
        timeout_ms: None,
    });
    let request = process::Request {
        command,
        args,
        cwd: options.cwd,
        env: options.env,
        stdin: options.stdin.map(|bytes| bytes.to_vec()),
        max_output_bytes: options.max_output_bytes.map(|bytes| bytes as usize),
        timeout: options
            .timeout_ms
            .map(|ms| std::time::Duration::from_millis(u64::from(ms))),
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
