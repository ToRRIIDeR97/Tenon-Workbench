use std::path::Path;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::Mutex;

use ignore::overrides::OverrideBuilder;
use ignore::{WalkBuilder, WalkState};
use napi::bindgen_prelude::AsyncTask;
use napi::{Env, Task};
use napi_derive::napi;

pub fn list(cwd: &str, globs: &[String], hidden: bool, follow: bool, limit: usize) -> Vec<String> {
    let root = Path::new(cwd);
    let mut overrides = OverrideBuilder::new(root);
    for glob in globs {
        if overrides.add(glob).is_err() {
            return Vec::new();
        }
    }
    let Ok(overrides) = overrides.build() else {
        return Vec::new();
    };
    let found = Mutex::new(Vec::new());
    let count = AtomicUsize::new(0);
    WalkBuilder::new(root)
        .follow_links(follow)
        .same_file_system(false)
        .overrides(overrides)
        .hidden(!hidden)
        .parents(true)
        .ignore(true)
        .git_global(true)
        .git_ignore(true)
        .git_exclude(true)
        .require_git(true)
        .add_custom_ignore_filename(".rgignore")
        .build_parallel()
        .run(|| {
            let found = &found;
            let count = &count;
            Box::new(move |entry| {
                let Ok(entry) = entry else {
                    return WalkState::Continue;
                };
                if !entry.file_type().is_some_and(|kind| kind.is_file()) {
                    return WalkState::Continue;
                }
                if count.fetch_add(1, Ordering::Relaxed) >= limit {
                    return WalkState::Quit;
                }
                let path = entry.path();
                let relative = path.strip_prefix(root).unwrap_or(path);
                let text = relative.to_string_lossy().replace('\\', "/");
                found.lock().expect("file list lock").push(text.trim_start_matches('/').to_string());
                WalkState::Continue
            })
        });
    let mut found = found.into_inner().expect("file list lock");
    found.truncate(limit);
    found
}

pub struct FilesListTask {
    cwd: String,
    globs: Vec<String>,
    hidden: bool,
    follow: bool,
    limit: f64,
}

impl Task for FilesListTask {
    type Output = Vec<String>;
    type JsValue = Vec<String>;

    fn compute(&mut self) -> napi::Result<Self::Output> {
        Ok(list(&self.cwd, &self.globs, self.hidden, self.follow, self.limit.max(0.0) as usize))
    }

    fn resolve(&mut self, _env: Env, output: Self::Output) -> napi::Result<Self::JsValue> {
        Ok(output)
    }
}

#[napi]
pub fn files_list(cwd: String, globs: Vec<String>, hidden: bool, follow: bool, limit: f64) -> AsyncTask<FilesListTask> {
    AsyncTask::new(FilesListTask { cwd, globs, hidden, follow, limit })
}
