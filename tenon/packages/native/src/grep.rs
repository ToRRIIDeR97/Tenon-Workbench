use napi::bindgen_prelude::AsyncTask;
use napi::{Env, Task};
use napi_derive::napi;
use tenon_engine::search::grep::{grep, Outcome};

#[napi(object)]
pub struct GrepOutput {
    pub lines: Vec<String>,
    pub invalid: Option<String>,
}

pub struct GrepTask {
    cwd: String,
    pattern: String,
    file: Option<String>,
    include: Option<String>,
    limit: f64,
}

impl Task for GrepTask {
    type Output = GrepOutput;
    type JsValue = GrepOutput;

    fn compute(&mut self) -> napi::Result<Self::Output> {
        let limit = self.limit.max(0.0) as usize;
        Ok(
            match grep(
                &self.cwd,
                &self.pattern,
                self.file.as_deref(),
                self.include.as_deref(),
                limit,
            ) {
                Outcome::Lines(lines) => GrepOutput {
                    lines,
                    invalid: None,
                },
                Outcome::Invalid(message) => GrepOutput {
                    lines: Vec::new(),
                    invalid: Some(message),
                },
            },
        )
    }

    fn resolve(&mut self, _env: Env, output: Self::Output) -> napi::Result<Self::JsValue> {
        Ok(output)
    }
}

#[napi]
pub fn grep_search(
    cwd: String,
    pattern: String,
    file: Option<String>,
    include: Option<String>,
    limit: f64,
) -> AsyncTask<GrepTask> {
    AsyncTask::new(GrepTask {
        cwd,
        pattern,
        file,
        include,
        limit,
    })
}
