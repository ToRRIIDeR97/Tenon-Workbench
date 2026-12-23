#![cfg(target_os = "linux")]

use std::fs;
use std::path::{Path, PathBuf};
use std::sync::Mutex;
use std::time::Duration;

use serde_json::{json, Map, Value};
use tenon_agent::ids;
use tenon_agent::permission::{Ask, Refusal};
use tenon_agent::shell::{acceptable, describe, name, Lookup, Setting};
use tenon_agent::tools::paths::Folder;
use tenon_agent::tools::shell::{allow, run, Shell, DEFAULT_TIMEOUT_MS};
use tenon_agent::tools::truncate::{Limits, MAX_BYTES, MAX_LINES};
use tenon_agent::tools::{Host, ToolError};
use tenon_engine::context::instructions::File;

const LONGEST: usize = 1000;
const ENDS: usize = 200;

#[derive(Default)]
struct Desk {
    asks: Mutex<Vec<Value>>,
    progress: Mutex<Vec<Value>>,
}

impl Host for Desk {
    async fn ask(&self, ask: Ask) -> Result<(), Refusal> {
        self.asks.lock().unwrap().push(json!({
            "permission": ask.permission,
            "patterns": ask.patterns,
            "always": ask.always,
            "metadata": ask.metadata,
        }));
        Ok(())
    }

    async fn progress(&self, _title: Option<String>, metadata: Value) {
        self.progress.lock().unwrap().push(metadata);
    }

    fn publish(&self, _kind: &str, _data: Value) {}

    async fn format(&self, _file: &str) -> bool {
        false
    }

    async fn touch(&self, _file: &str) {}

    async fn diagnostics(&self) -> Map<String, Value> {
        Map::new()
    }

    fn warm(&self, _file: &str) {}

    async fn nearby_instructions(&self, _file: &str) -> Vec<File> {
        Vec::new()
    }

    async fn save_todos(&self, _todos: Value) -> Result<(), ToolError> {
        Ok(())
    }

    async fn shell_env(&self, _cwd: &str) -> Vec<(String, String)> {
        let added = [
            ("SAMPLE", "sample"),
            ("TENON_SERVER_PASSWORD", "secret"),
            ("tenon_mail_token", "secret"),
        ];
        let added = added.map(|(name, value)| (name.to_owned(), value.to_owned()));
        std::env::vars().chain(added).collect()
    }

    async fn question(&self, _questions: Value) -> Result<Vec<Vec<String>>, ToolError> {
        Ok(Vec::new())
    }
}

struct Root(PathBuf);

impl Drop for Root {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.0);
    }
}

impl Root {
    fn new() -> Self {
        let folder = std::env::temp_dir().canonicalize().unwrap();
        let folder = folder.join(format!("tenon-shell-{}", &ids::ascending("tool")[24..]));
        for name in ["work/app/src", "outside", "bin", "saved"] {
            fs::create_dir_all(folder.join(name)).unwrap();
        }
        fs::write(folder.join("work/app/note.txt"), "note").unwrap();
        for name in ["bash", "sh", "pwsh", "powershell", "cmd"] {
            fs::write(folder.join("bin").join(name), "").unwrap();
        }
        Self(folder)
    }

    fn path(&self, name: &str) -> String {
        self.0.join(name).to_string_lossy().into_owned()
    }

    fn fill(&self, value: &str) -> String {
        value.replace("$ROOT", self.0.to_str().unwrap())
    }

    fn tidy(&self, value: &Value) -> Value {
        match value {
            Value::String(text) => self.tidy_text(text).into(),
            Value::Array(items) => items.iter().map(|item| self.tidy(item)).collect(),
            Value::Object(items) => {
                let items = items
                    .iter()
                    .map(|(key, item)| (key.clone(), self.tidy(item)));
                Value::Object(items.collect())
            }
            other => other.clone(),
        }
    }

    fn tidy_text(&self, text: &str) -> String {
        let home = std::env::home_dir().unwrap();
        let mut text = text.replace(self.0.to_str().unwrap(), "$ROOT");
        text = text.replace(home.to_str().unwrap(), "$HOMEDIR");
        while let Some(at) = text.find("$ROOT/saved/tool_") {
            let start = at + "$ROOT/saved/tool_".len();
            let rest = text[start..].find(|letter: char| !letter.is_alphanumeric());
            let end = rest.map_or(text.len(), |rest| start + rest);
            text.replace_range(at..end, "$FILE");
        }
        let letters: Vec<char> = text.chars().collect();
        if letters.len() <= LONGEST {
            return text;
        }
        let part = |letters: &[char]| letters.iter().collect::<String>();
        let (start, end) = (&letters[..ENDS], &letters[letters.len() - ENDS..]);
        format!("{}<{}>{}", part(start), letters.len(), part(end))
    }
}

fn compare(case: &Value, found: &Value) -> usize {
    let mut wrong = 0;
    for (key, value) in found.as_object().unwrap() {
        if *value != case[key] {
            wrong += 1;
            let input = (&case["shell"], &case["args"]);
            println!("{input:?} {key}\n  RUST {value}\n  TS   {}", case[key]);
        }
    }
    wrong
}

fn folder_of(root: &Root, case: &Value) -> (String, String) {
    let worktree = case["worktree"].as_str().unwrap_or("$ROOT/work");
    (root.path("work/app"), root.fill(worktree))
}

async fn check_scans(source: &str) -> usize {
    std::env::set_var("TENON_SAMPLE", "/made-up/sample");
    let root = Root::new();
    let mut wrong = 0;
    for line in source.lines() {
        let case: Value = serde_json::from_str(line).unwrap();
        let (directory, worktree) = folder_of(&root, &case);
        let folder = Folder {
            directory: &directory,
            worktree: &worktree,
        };
        let shell = root.fill(case["shell"].as_str().unwrap());
        let args = case["args"].as_object().unwrap();
        let command = root.fill(args["command"].as_str().unwrap());
        let workdir = args.get("workdir").and_then(Value::as_str).unwrap_or("");
        let desk = Desk::default();
        let workdir = root.fill(workdir);
        let allowed = allow(&desk, &folder, &shell, &command, &workdir).await;
        allowed.unwrap();
        let asks = Value::Array(desk.asks.into_inner().unwrap());
        wrong += compare(&case, &json!({ "asks": root.tidy(&asks) }));
    }
    wrong
}

#[tokio::test]
async fn permission_checks_match_typescript() {
    let source = include_str!("fixtures/shell-scans.jsonl");
    assert_eq!(check_scans(source).await, 0);
}

#[tokio::test]
async fn runs_match_typescript() {
    let root = Root::new();
    let mut wrong = 0;
    for line in include_str!("fixtures/shell-runs.jsonl").lines() {
        let case: Value = serde_json::from_str(line).unwrap();
        let (directory, worktree) = folder_of(&root, &case);
        let folder = Folder {
            directory: &directory,
            worktree: &worktree,
        };
        let saved = root.path("saved");
        let limits = Limits {
            folder: Path::new(&saved),
            max_lines: case["lines"].as_f64().unwrap_or(MAX_LINES),
            max_bytes: case["bytes"].as_f64().unwrap_or(MAX_BYTES),
            can_delegate: false,
        };
        let shell = Shell {
            path: case["shell"].as_str().unwrap(),
            default_timeout_ms: DEFAULT_TIMEOUT_MS,
        };
        let stop = async {
            match case["stop"].as_u64() {
                Some(wait) => tokio::time::sleep(Duration::from_millis(wait)).await,
                None => std::future::pending().await,
            }
        };
        let desk = Desk::default();
        let args = serde_json::from_str(&root.fill(&case["args"].to_string())).unwrap();
        let result = run(&desk, &folder, &limits, &shell, stop, args).await;
        let mut kept = Value::Null;
        let result = match result {
            Ok(done) => {
                if let Some(file) = done.metadata["outputPath"].as_str() {
                    kept = fs::read_to_string(file).unwrap().into();
                }
                json!({ "title": done.title, "output": done.output, "metadata": done.metadata })
            }
            Err(error) => json!({ "error": error.to_string() }),
        };
        let progress = desk.progress.into_inner().unwrap();
        let progress: Vec<_> = progress
            .first()
            .into_iter()
            .chain(progress.last())
            .collect();
        let found = json!({
            "result": result,
            "saved": kept,
            "asks": desk.asks.into_inner().unwrap(),
            "progress": progress,
        });
        wrong += compare(&case, &root.tidy(&found));
    }
    assert_eq!(wrong, 0);
}

async fn leaves_running(command: &str, wait: Option<Duration>) -> bool {
    let root = Root::new();
    let directory = root.path("work/app");
    let folder = Folder {
        directory: &directory,
        worktree: &directory,
    };
    let saved = root.path("saved");
    let limits = Limits {
        folder: Path::new(&saved),
        max_lines: MAX_LINES,
        max_bytes: MAX_BYTES,
        can_delegate: false,
    };
    let shell = Shell {
        path: "/bin/bash",
        default_timeout_ms: DEFAULT_TIMEOUT_MS,
    };
    let desk = Desk::default();
    let args = json!({ "command": command });
    let running = run(
        &desk,
        &folder,
        &limits,
        &shell,
        std::future::pending(),
        args,
    );
    let ended = tokio::time::timeout(wait.unwrap_or(Duration::MAX), running).await;
    assert_eq!(ended.is_err(), wait.is_some());
    tokio::time::sleep(Duration::from_millis(1200)).await;
    Path::new(&directory).join("late.txt").exists()
}

#[tokio::test]
async fn background_commands_outlive_only_a_successful_run() {
    let late = "(sleep 1; echo late > late.txt) &";
    assert!(leaves_running(late, None).await);
    assert!(!leaves_running(&format!("{late} exit 4"), None).await);
}

#[tokio::test]
async fn dropping_a_run_ends_its_whole_group() {
    let wait = Some(Duration::from_millis(200));
    let command = "(sleep 1; echo late > late.txt) & sleep 1; echo late > late.txt";
    assert!(!leaves_running(command, wait).await);
}

#[test]
fn chooses_a_shell() {
    let root = Root::new();
    let choose = |configured: Option<&str>, from_environment: Option<&str>| {
        acceptable(&Lookup {
            configured,
            from_environment,
            git_bash: None,
            extra_folder: Path::new("/made-up"),
        })
    };
    let own = root.path("bin/zsh");
    fs::write(&own, "").unwrap();
    let fish = root.path("bin/fish");
    fs::write(&fish, "").unwrap();
    let default = choose(None, None);
    assert_eq!(name(&default), "bash");
    assert_eq!(choose(Some(&own), Some("/bin/sh")), own);
    assert_eq!(choose(None, Some(&own)), own);
    assert_eq!(choose(Some(&fish), Some(&own)), default);
    assert_eq!(choose(Some("/made-up/zsh"), Some(&own)), default);
    assert_eq!(name(&choose(Some("sh"), None)), "sh");
}

#[test]
fn describes_each_shell() {
    let text = |shell: &str, os: &str| {
        describe(&Setting {
            os,
            shell,
            temporary: "/made-up/tmp",
            max_lines: 2000.0,
            max_bytes: 51_200.0,
            timeout: 120_000.0,
        })
    };
    for (shell, os, expected) in [
        ("zsh", "darwin", "OS: darwin, Shell: zsh"),
        ("cmd", "win32", "# cmd.exe shell notes"),
        ("pwsh", "win32", "`foo\\bar`"),
        ("pwsh", "linux", "`foo/bar`"),
        ("powershell", "win32", "Windows PowerShell (5.1)"),
    ] {
        let text = text(shell, os);
        assert!(text.contains(expected), "{shell}");
        assert!(text.contains("exceeds 2000 lines or 51200 bytes"));
        assert!(text.contains("time out after 120000ms"));
        assert!(text.contains("`/made-up/tmp`") && !text.contains("{{"));
    }
}
