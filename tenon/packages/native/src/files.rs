use napi::bindgen_prelude::AsyncTask;
use napi::{Env, Task};
use napi_derive::napi;
use tenon_engine::search::list::list;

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
        Ok(list(
            &self.cwd,
            &self.globs,
            self.hidden,
            self.follow,
            self.limit.max(0.0) as usize,
        ))
    }

    fn resolve(&mut self, _env: Env, output: Self::Output) -> napi::Result<Self::JsValue> {
        Ok(output)
    }
}

#[napi]
pub fn files_list(
    cwd: String,
    globs: Vec<String>,
    hidden: bool,
    follow: bool,
    limit: f64,
) -> AsyncTask<FilesListTask> {
    AsyncTask::new(FilesListTask {
        cwd,
        globs,
        hidden,
        follow,
        limit,
    })
}
