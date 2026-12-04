mod diff;
mod search;

use napi_derive::napi;

pub use diff::{DiffBatchResult, DiffItem, DiffResult};
pub use search::{FuzzyHit, WorkspaceIndex};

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

#[napi]
pub fn index_workspace(base_path: String, limit: Option<u32>) -> WorkspaceIndex {
    search::index_workspace(&base_path, limit)
}

#[napi]
pub fn fuzzy_filter(query: String, candidates: Vec<String>, limit: Option<u32>) -> Vec<FuzzyHit> {
    search::fuzzy_filter(&query, candidates, limit)
}
