#![cfg(unix)]

use std::collections::BTreeMap;
use std::fs;
use std::os::unix::fs::PermissionsExt;
use std::path::{Path, PathBuf};

use serde::Deserialize;
use serde_json::{json, Value};
use tenon_agent::format::{Formatters, Packages, Place};
use tenon_agent::ids;
use tenon_agent::tools::paths::Folder;

#[derive(Deserialize)]
struct Case {
    programs: BTreeMap<String, String>,
    files: BTreeMap<String, String>,
    directory: String,
    worktree: String,
    config: Value,
    experimental: bool,
    packages: Vec<String>,
    format: Vec<String>,
    results: Value,
}

struct Root(PathBuf);

impl Drop for Root {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.0);
    }
}

struct Store {
    root: PathBuf,
    allowed: Vec<String>,
}

impl Packages for Store {
    async fn program(&self, package: &str) -> Option<String> {
        assert!(self.allowed.iter().any(|name| name == package));
        let program = self.root.join("store").join(package);
        Some(program.to_str().unwrap().to_owned())
    }
}

fn write(file: &Path, text: &str) {
    fs::create_dir_all(file.parent().unwrap()).unwrap();
    fs::write(file, text).unwrap();
    fs::set_permissions(file, fs::Permissions::from_mode(0o755)).unwrap();
}

async fn check(source: &str) -> usize {
    let mut count = 0;
    for (index, line) in source.lines().enumerate() {
        let path = PathBuf::from("/tmp").join(ids::ascending("tenon-format"));
        fs::create_dir_all(path.join("bin")).unwrap();
        fs::create_dir_all(path.join("work/app")).unwrap();
        let root = Root(fs::canonicalize(path).unwrap());
        let text = root.0.to_str().unwrap();
        let case: Case = serde_json::from_str(&line.replace("$ROOT", text)).unwrap();
        for (name, contents) in &case.programs {
            write(&root.0.join("bin").join(name), contents);
        }
        for (name, contents) in &case.files {
            write(&root.0.join(name.trim_start_matches('/')), contents);
        }
        for name in &case.packages {
            let program = name.split('/').next_back().unwrap();
            let script = format!(
                "#!/bin/sh\necho \"{program} $BUN_BE_BUN $EXTRA|$PWD|$*\" >> \"{text}/log\"\n"
            );
            write(&root.0.join("store").join(name), &script);
        }
        std::env::set_var("PATH", root.0.join("bin"));
        let store = Store {
            root: root.0.clone(),
            allowed: case.packages,
        };
        let programs = root.0.join("none");
        let place = Place {
            folder: Folder {
                directory: &case.directory,
                worktree: &case.worktree,
            },
            programs: &programs,
        };
        let formatters = Formatters::new(&case.config, case.experimental);
        let mut results = Vec::new();
        for file in &case.format {
            let ran = formatters.format(&place, &store, file).await;
            let log = fs::read_to_string(root.0.join("log")).unwrap_or_default();
            let _ = fs::remove_file(root.0.join("log"));
            let lines = log.lines().filter(|line| !line.ends_with("--help"));
            results.push(json!([ran, lines.collect::<Vec<_>>()]));
            count += 1;
        }
        let status = formatters.status(&place, &store).await;
        let status = status.iter().map(|item| {
            json!({ "name": item.name, "extensions": item.extensions, "enabled": item.enabled })
        });
        let status: Vec<_> = status.collect();
        assert_eq!(json!(results), case.results["format"], "line {index}");
        assert_eq!(json!(status), case.results["status"], "line {index}");
    }
    count
}

#[tokio::test]
async fn runs_the_same_formatters() {
    assert!(check(include_str!("fixtures/format-cases.jsonl")).await >= 600);
}
