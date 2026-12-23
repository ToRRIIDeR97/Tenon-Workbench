#![cfg(unix)]

use std::collections::BTreeMap;
use std::fs;
use std::path::PathBuf;

use reqwest::Client;
use serde::Deserialize;
use serde_json::{json, Value};
use tenon_agent::ids;
use tenon_agent::instructions::{loaded, Lookup, Nearby};
use tenon_agent::tools::paths::Folder;
use tenon_engine::context::instructions::File;
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::TcpListener;

#[derive(Deserialize)]
struct Read {
    file: String,
    message: String,
    loaded: Vec<Value>,
}

#[derive(Deserialize)]
struct Step {
    files: BTreeMap<String, Option<String>>,
    read: Option<Read>,
    clear: Option<String>,
}

#[derive(Deserialize)]
struct Case {
    directory: String,
    worktree: String,
    claude: bool,
    project: bool,
    #[serde(default)]
    instructions: Vec<String>,
    steps: Vec<Step>,
    results: Vec<Value>,
}

struct Root(PathBuf);

impl Root {
    fn new() -> Self {
        let path = PathBuf::from("/tmp").join(ids::ascending("tenon-rules"));
        fs::create_dir_all(path.join("work/rules")).unwrap();
        fs::create_dir_all(path.join("home/notes")).unwrap();
        let root = Self(fs::canonicalize(path).unwrap());
        let link = root.0.join("work/rules/to");
        std::os::unix::fs::symlink(root.0.join("home/notes"), link).unwrap();
        root
    }

    fn join(&self, path: &str) -> String {
        self.0.join(path).to_str().unwrap().to_owned()
    }
}

impl Drop for Root {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.0);
    }
}

fn shown(file: File) -> String {
    format!("Instructions from: {}\n{}", file.path, file.content)
}

fn sorted(mut items: Vec<String>) -> Vec<String> {
    items.sort_by(|left, right| left.encode_utf16().cmp(right.encode_utf16()));
    items
}

async fn check(source: &str) -> usize {
    let client = Client::new();
    let mut steps = 0;
    for (index, line) in source.lines().enumerate() {
        let root = Root::new();
        let text = root.0.to_str().unwrap();
        let case: Case = serde_json::from_str(&line.replace("$ROOT", text)).unwrap();
        let (config, home, data) = (root.join("config"), root.join("home"), root.0.join("data"));
        let lookup = Lookup {
            folder: Folder {
                directory: &case.directory,
                worktree: &case.worktree,
            },
            config: &config,
            home: &home,
            data: &data,
            claude_files: case.claude,
            project_files: case.project,
            configured: &case.instructions,
        };
        let nearby = Nearby::default();
        for (step, expected) in case.steps.iter().zip(&case.results) {
            for (file, contents) in &step.files {
                let file = root.0.join(file);
                fs::create_dir_all(file.parent().unwrap()).unwrap();
                match contents {
                    Some(contents) => fs::write(file, contents).unwrap(),
                    None => drop(fs::remove_file(file)),
                }
            }
            if let Some(message) = &step.clear {
                nearby.clear(message);
            }
            let near = step.read.as_ref().map_or(Vec::new(), |read| {
                let loaded = loaded(&[json!({ "parts": read.loaded })]);
                nearby.resolve(&lookup, &loaded, &read.file, &read.message)
            });
            let paths = lookup.paths();
            let system = lookup.system(&client).await;
            let found = json!({
                "fixed": if case.instructions.is_empty() { paths } else { sorted(paths) },
                "system": sorted(system.into_iter().map(shown).collect()),
                "near": near.into_iter().map(shown).collect::<Vec<_>>(),
            });
            assert!(
                found == *expected,
                "line {index} {:?}\nRUST {found}\nTS   {expected}",
                case.instructions
            );
            steps += 1;
        }
    }
    steps
}

#[tokio::test]
async fn finds_the_same_instruction_files() {
    let steps = check(include_str!("fixtures/instruction-steps.jsonl")).await;
    assert_eq!(steps, 400);
}

#[tokio::test]
async fn fetches_instructions_from_urls() {
    let server = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let address = server.local_addr().unwrap();
    let serve = tokio::spawn(async move {
        let mut seen = Vec::new();
        while seen.len() < 7 {
            let (mut stream, _) = server.accept().await.unwrap();
            let mut request = [0; 1024];
            let size = stream.read(&mut request).await.unwrap();
            let request = String::from_utf8_lossy(&request[..size]).into_owned();
            let path = request.split(' ').nth(1).unwrap().to_owned();
            let again = seen.contains(&path);
            let answer = match path.as_str() {
                "/ok" => "200 OK\r\ncontent-length: 5\r\n\r\nrules",
                "/flaky" if again => "200 OK\r\ncontent-length: 5\r\n\r\nlater",
                "/flaky" | "/down" => "503 Busy\r\ncontent-length: 0\r\n\r\n",
                _ => "404 Missing\r\ncontent-length: 4\r\n\r\nnope",
            };
            let answer = format!(
                "HTTP/1.1 {}",
                answer.replacen("\r\n", "\r\nconnection: close\r\n", 1)
            );
            stream.write_all(answer.as_bytes()).await.unwrap();
            seen.push(path);
        }
        seen
    });
    let root = Root::new();
    let work = root.join("work");
    let paths = ["missing", "flaky", "ok", "down"];
    let urls: Vec<_> = paths.map(|path| format!("http://{address}/{path}")).into();
    let lookup = Lookup {
        folder: Folder {
            directory: &work,
            worktree: &work,
        },
        config: &work,
        home: &work,
        data: &root.0,
        claude_files: true,
        project_files: true,
        configured: &urls,
    };
    let found = lookup
        .system(&Client::builder().no_proxy().build().unwrap())
        .await;
    let found: Vec<_> = found.iter().map(|file| file.content.as_str()).collect();
    assert_eq!(found, ["later", "rules"]);
    let seen = serve.await.unwrap();
    assert_eq!(seen.iter().filter(|path| *path == "/down").count(), 3);
    assert_eq!(seen.iter().filter(|path| *path == "/missing").count(), 1);
}
