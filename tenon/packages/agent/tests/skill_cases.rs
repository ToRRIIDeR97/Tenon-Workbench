#![cfg(unix)]

use std::collections::BTreeMap;
use std::fs;
use std::path::PathBuf;
use std::sync::Mutex;

use reqwest::Client;
use serde::Deserialize;
use serde_json::{json, Map, Value};
use tenon_agent::ids;
use tenon_agent::permission::{from_config, Ask, Refusal};
use tenon_agent::skills::{describe, pull, Lookup, Skill, BUILT_IN};
use tenon_agent::tools::paths::Folder;
use tenon_agent::tools::truncate::{finish, Limits, MAX_BYTES, MAX_LINES};
use tenon_agent::tools::{skill, Host, ToolError};
use tenon_engine::context::instructions::File;
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::TcpListener;

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Case {
    files: BTreeMap<String, String>,
    directory: String,
    worktree: String,
    external: bool,
    claude: bool,
    trusted: bool,
    config_folders: Vec<String>,
    paths: Vec<String>,
    rules: Value,
    ask: Vec<String>,
    results: Value,
}

struct Root(PathBuf);

impl Root {
    fn new() -> Self {
        let path = PathBuf::from("/tmp").join(ids::ascending("tenon-skills"));
        for folder in ["home", "store/skills", "work/app", "config"] {
            fs::create_dir_all(path.join(folder)).unwrap();
        }
        let root = fs::canonicalize(path).unwrap();
        for link in ["work/app/linked", "home/.agents-link"] {
            std::os::unix::fs::symlink(root.join("store/skills"), root.join(link)).unwrap();
        }
        Self(root)
    }
}

impl Drop for Root {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.0);
    }
}

#[derive(Default)]
struct Desk {
    asks: Mutex<Vec<Value>>,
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
    async fn progress(&self, _title: Option<String>, _metadata: Value) {}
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
        Vec::new()
    }
    async fn question(&self, _questions: Value) -> Result<Vec<Vec<String>>, ToolError> {
        Ok(Vec::new())
    }
}

fn sorted(mut items: Vec<String>) -> Vec<String> {
    items.sort_by(|left, right| left.encode_utf16().cmp(right.encode_utf16()));
    items
}

fn shown(skill: &Skill) -> Value {
    let mut shown = Map::new();
    shown.insert("name".into(), skill.name.clone().into());
    if let Some(description) = &skill.description {
        shown.insert("description".into(), description.clone().into());
    }
    shown.insert("location".into(), skill.location.clone().into());
    let content = match skill.location == BUILT_IN {
        true => skill.content.encode_utf16().count().into(),
        false => skill.content.clone().into(),
    };
    shown.insert("content".into(), content);
    Value::Object(shown)
}

fn ordered(output: &str) -> String {
    let (head, tail) = output.split_once("<skill_files>\n").unwrap();
    if head.contains("Base directory for this skill: .\n") {
        return "$BUILT_IN".into();
    }
    let (files, end) = tail.split_once("\n</skill_files>").unwrap();
    let files = sorted(files.split('\n').map(str::to_owned).collect()).join("\n");
    format!("{head}<skill_files>\n{files}\n</skill_files>{end}")
}

async fn check(source: &str) -> usize {
    let client = Client::new();
    let mut count = 0;
    for (index, line) in source.lines().enumerate() {
        let root = Root::new();
        let text = root.0.to_str().unwrap();
        let case: Case = serde_json::from_str(&line.replace("$ROOT", text)).unwrap();
        for (file, contents) in &case.files {
            let file = root.0.join(file);
            fs::create_dir_all(file.parent().unwrap()).unwrap();
            fs::write(file, contents).unwrap();
        }
        let home = root.0.join("home").to_str().unwrap().to_owned();
        let lookup = Lookup {
            folder: Folder {
                directory: &case.directory,
                worktree: &case.worktree,
            },
            home: &home,
            cache: &root.0,
            external: case.external,
            claude: case.claude,
            untrusted: (!case.trusted).then_some(case.worktree.as_str()),
            config_folders: &case.config_folders,
            paths: &case.paths,
            urls: &[],
        };
        let skills = lookup.load(&client).await;
        let mut config = Map::new();
        config.insert("skill".into(), case.rules);
        let rules = from_config(&config, &home);
        let allowed = skills.allowed(&rules);
        let mut loaded = Vec::new();
        for name in &case.ask {
            let desk = Desk::default();
            let limits = Limits {
                folder: &root.0.join("output"),
                max_lines: MAX_LINES,
                max_bytes: MAX_BYTES,
                can_delegate: false,
            };
            let result = skill::run(&desk, &skills, json!({ "name": name })).await;
            let result = match result.and_then(|output| finish(output, &limits)) {
                Err(error) => json!({ "error": error.to_string() }),
                Ok(output) => json!({
                    "title": output.title,
                    "output": ordered(&output.output),
                    "metadata": output.metadata,
                }),
            };
            loaded.push(json!({ "result": result, "asks": desk.asks.into_inner().unwrap() }));
            count += 1;
        }
        let mut list: Vec<_> = skills.list.iter().collect();
        list.sort_by(|left, right| left.name.encode_utf16().cmp(right.name.encode_utf16()));
        let found = json!({
            "list": list.into_iter().map(shown).collect::<Vec<_>>(),
            "folders": sorted(skills.folders.clone()),
            "problems": sorted(skills.problems.clone()),
            "allowed": allowed.iter().map(|skill| &skill.name).collect::<Vec<_>>(),
            "short": describe(&allowed, false),
            "long": describe(&allowed, true),
            "loaded": loaded,
        });
        for (key, expected) in case.results.as_object().unwrap() {
            assert!(
                found[key] == *expected,
                "line {index} {key}\nRUST {}\nTS   {expected}",
                found[key]
            );
        }
    }
    count
}

#[tokio::test]
async fn finds_and_loads_the_same_skills() {
    assert!(check(include_str!("fixtures/skill-cases.jsonl")).await >= 400);
}

fn answer(path: &str, round: usize) -> Option<String> {
    let skill = |name: &str, version: &str, files: &[&str]| {
        let mut skill = json!({ "name": name, "files": files });
        if !version.is_empty() {
            skill["version"] = version.into();
        }
        skill
    };
    let versions = [
        skill("mutable", "1", &["SKILL.md", "old.md"]),
        skill("mutable", "2", &["SKILL.md", "missing.md"]),
        skill("mutable", "3", &["SKILL.md"]),
        skill("mutable", "3", &["SKILL.md"]),
    ];
    match path {
        "/list/index.json" => Some(
            json!({ "skills": [
                versions[round],
                skill("../escaped", "", &["SKILL.md"]),
                skill("climber", "", &["SKILL.md", "../../climbed.md"]),
                skill("encoded", "", &["SKILL.md", "%2e%2e/%2e%2e/climbed.md"]),
                skill("absolute", "", &["SKILL.md", "/climbed.md"]),
                skill("elsewhere", "", &["SKILL.md", "https://example.invalid/x"]),
                skill("incomplete", "", &["other.md"]),
                skill("gone", "", &["SKILL.md"]),
                skill("plain name", "", &["SKILL.md", "deep/note.md"]),
            ] })
            .to_string(),
        ),
        "/bad/index.json" => Some("{\"skills\":[{\"name\":4,\"files\":[]}]}".into()),
        "/list/mutable/SKILL.md" => Some(format!("round {round}")),
        "/list/gone/SKILL.md" | "/list/mutable/missing.md" => None,
        _ if path.starts_with("/list/") => Some(path.to_owned()),
        _ => None,
    }
}

#[tokio::test]
async fn keeps_remote_skills_inside_the_cache() {
    let server = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let address = server.local_addr().unwrap();
    static SEEN: Mutex<(usize, Vec<String>)> = Mutex::new((0, Vec::new()));
    tokio::spawn(async move {
        loop {
            let (mut stream, _) = server.accept().await.unwrap();
            let mut request = [0; 2048];
            let size = stream.read(&mut request).await.unwrap();
            let request = String::from_utf8_lossy(&request[..size]).into_owned();
            let path = request.split(' ').nth(1).unwrap_or_default().to_owned();
            let round = {
                let mut seen = SEEN.lock().unwrap();
                seen.1.push(path.clone());
                seen.0
            };
            let (status, body) = match answer(&path, round) {
                Some(body) => ("200 OK", body),
                None => ("404 Missing", String::new()),
            };
            let answer = format!(
                "HTTP/1.1 {status}\r\nconnection: close\r\ncontent-length: {}\r\n\r\n{body}",
                body.len()
            );
            stream.write_all(answer.as_bytes()).await.unwrap();
        }
    });
    let root = Root::new();
    let client = Client::builder().no_proxy().build().unwrap();
    let cache = root.0.join("cache");
    let file = |name: &str| fs::read_to_string(cache.join("skills").join(name)).ok();
    let expected: Vec<_> = ["mutable", "plain name"]
        .map(|name| cache.join("skills").join(name).to_str().unwrap().to_owned())
        .into();
    for (round, contents, old) in [
        (0, "round 0", true),
        (1, "round 0", true),
        (2, "round 2", false),
        (3, "round 2", false),
    ] {
        SEEN.lock().unwrap().0 = round;
        let url = format!("http://{address}/list{}", ["", "/"][round % 2]);
        assert_eq!(pull(&client, &cache, &url).await, expected, "round {round}");
        assert_eq!(file("mutable/SKILL.md").as_deref(), Some(contents));
        assert_eq!(file("mutable/old.md").is_some(), old);
    }
    assert!(file("plain name/deep/note.md").is_some());
    let mut names: Vec<_> = fs::read_dir(cache.join("skills"))
        .unwrap()
        .map(|entry| entry.unwrap().file_name().into_string().unwrap())
        .collect();
    names.sort();
    assert_eq!(names, ["mutable", "plain name"]);
    assert_eq!(fs::read_dir(&cache).unwrap().count(), 1);
    let seen = SEEN.lock().unwrap().1.clone();
    let fetched = |path: &str| seen.iter().filter(|seen| *seen == path).count();
    assert_eq!(fetched("/list/mutable/SKILL.md"), 3);
    assert_eq!(fetched("/list/plain%20name/SKILL.md"), 1);
    assert!(pull(&client, &cache, &format!("http://{address}/bad"))
        .await
        .is_empty());
    assert!(pull(&client, &cache, &format!("http://{address}/none"))
        .await
        .is_empty());
    assert!(pull(&client, &cache, "not a url").await.is_empty());
}
#[tokio::test]
async fn follows_links_once_when_they_loop() {
    let root = Root::new();
    let skills = root.0.join("config/skills");
    fs::create_dir_all(skills.join("one")).unwrap();
    fs::write(skills.join("one/SKILL.md"), "---\nname: one\n---\n").unwrap();
    std::os::unix::fs::symlink(&skills, skills.join("one/back")).unwrap();
    let text = root.0.to_str().unwrap();
    let lookup = Lookup {
        folder: Folder {
            directory: text,
            worktree: text,
        },
        home: text,
        cache: &root.0,
        external: false,
        claude: false,
        untrusted: None,
        config_folders: &[format!("{text}/config")],
        paths: &[],
        urls: &[],
    };
    let found = lookup.files(&Client::new()).await;
    assert_eq!(found, [format!("{text}/config/skills/one/SKILL.md")]);
}
