use std::path::{Path, PathBuf};
use std::sync::Mutex;

use grep_matcher::LineTerminator;
use grep_printer::JSONBuilder;
use grep_regex::{RegexMatcher, RegexMatcherBuilder};
use grep_searcher::{BinaryDetection, Searcher, SearcherBuilder};
use ignore::overrides::OverrideBuilder;
use ignore::{DirEntry, WalkBuilder, WalkState};
use napi::bindgen_prelude::AsyncTask;
use napi::{Env, Task};
use napi_derive::napi;

const RECORD: &str = "{\"type\":\"match\"";

pub enum Outcome {
    Lines(Vec<String>),
    Invalid(String),
}

fn suggest(message: String) -> String {
    let message = if message.contains("the literal") && message.contains("not allowed") {
        format!(
            "{message}\n\nConsider enabling multiline mode with the --multiline flag (or -U for short).\nWhen multiline mode is enabled, new line characters can be matched."
        )
    } else {
        message
    };
    if message.contains("pattern contains \"\\0\"") {
        format!(
            "{message}\n\nConsider enabling text mode with the --text flag (or -a for short). Otherwise,\nbinary detection is enabled and matching a NUL byte is impossible."
        )
    } else {
        message
    }
}

fn matcher(pattern: &str) -> Result<RegexMatcher, String> {
    RegexMatcherBuilder::new()
        .multi_line(true)
        .unicode(true)
        .octal(false)
        .fixed_strings(false)
        .case_insensitive(false)
        .line_terminator(Some(b'\n'))
        .dot_matches_new_line(false)
        .ban_byte(Some(b'\x00'))
        .build_many(&[pattern])
        .map_err(|error| suggest(error.to_string()))
}

fn searcher() -> Searcher {
    SearcherBuilder::new()
        .line_terminator(LineTerminator::byte(b'\n'))
        .line_number(true)
        .multi_line(false)
        .build()
}

fn display(root: &str, base: &Path, entry: &Path) -> PathBuf {
    match entry.strip_prefix(base) {
        Ok(relative) if relative.as_os_str().is_empty() => PathBuf::from(root),
        Ok(relative) => Path::new(root).join(relative),
        Err(_) => entry.to_path_buf(),
    }
}

fn search(matcher: &RegexMatcher, entry: &DirEntry, shown: &Path) -> Vec<String> {
    let explicit = entry.depth() == 0;
    let mut searcher = searcher();
    searcher.set_binary_detection(if explicit {
        BinaryDetection::convert(b'\x00')
    } else {
        BinaryDetection::quit(b'\x00')
    });
    let mut printer = JSONBuilder::new().pretty(false).always_begin_end(false).build(Vec::new());
    {
        let mut sink = printer.sink_with_path(matcher, shown);
        let _ = if explicit && !cfg!(target_os = "macos") {
            match std::fs::read(entry.path()) {
                Ok(bytes) if !bytes.is_empty() => searcher.search_slice(matcher, &bytes, &mut sink),
                _ => searcher.search_path(matcher, entry.path(), &mut sink),
            }
        } else {
            searcher.search_path(matcher, entry.path(), &mut sink)
        };
    }
    String::from_utf8_lossy(printer.get_mut())
        .lines()
        .filter(|line| line.starts_with(RECORD))
        .map(str::to_string)
        .collect()
}

fn searchable(entry: &DirEntry) -> bool {
    if entry.depth() == 0 {
        return !entry.path().is_dir();
    }
    entry.file_type().is_some_and(|kind| kind.is_file())
}

pub fn grep(cwd: &str, pattern: &str, file: Option<&str>, include: Option<&str>, limit: usize) -> Outcome {
    let matcher = match matcher(pattern) {
        Ok(matcher) => matcher,
        Err(message) => {
            let message = format!("rg: {message}");
            if message.contains("regex parse error") || message.contains("error parsing regex") {
                return Outcome::Invalid(message);
            }
            return Outcome::Lines(Vec::new());
        }
    };
    let cwd = Path::new(cwd);
    let mut overrides = OverrideBuilder::new(cwd);
    for glob in include.into_iter().chain(["!**/.git/**"]) {
        if overrides.add(glob).is_err() {
            return Outcome::Lines(Vec::new());
        }
    }
    let Ok(overrides) = overrides.build() else {
        return Outcome::Lines(Vec::new());
    };
    let root = file.unwrap_or(".");
    let base = cwd.join(root);
    let found = Mutex::new(Vec::new());
    let wanted = limit.saturating_add(1);
    WalkBuilder::new(&base)
        .follow_links(false)
        .same_file_system(false)
        .overrides(overrides)
        .hidden(false)
        .parents(true)
        .ignore(true)
        .git_global(true)
        .git_ignore(true)
        .git_exclude(true)
        .require_git(true)
        .add_custom_ignore_filename(".rgignore")
        .build_parallel()
        .run(|| {
            let (found, matcher, base) = (&found, &matcher, &base);
            Box::new(move |entry| {
                let Ok(entry) = entry else {
                    return WalkState::Continue;
                };
                if !searchable(&entry) {
                    return WalkState::Continue;
                }
                if found.lock().expect("grep lock").len() >= wanted {
                    return WalkState::Quit;
                }
                let lines = search(matcher, &entry, &display(root, base, entry.path()));
                if lines.is_empty() {
                    return WalkState::Continue;
                }
                let mut found = found.lock().expect("grep lock");
                found.extend(lines);
                if found.len() >= wanted {
                    return WalkState::Quit;
                }
                WalkState::Continue
            })
        });
    let mut found = found.into_inner().expect("grep lock");
    found.truncate(wanted);
    Outcome::Lines(found)
}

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
        Ok(match grep(&self.cwd, &self.pattern, self.file.as_deref(), self.include.as_deref(), limit) {
            Outcome::Lines(lines) => GrepOutput { lines, invalid: None },
            Outcome::Invalid(message) => GrepOutput { lines: Vec::new(), invalid: Some(message) },
        })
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
    AsyncTask::new(GrepTask { cwd, pattern, file, include, limit })
}
