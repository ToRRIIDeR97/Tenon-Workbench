#![cfg(unix)]

use std::collections::BTreeMap;
use std::fs;
use std::path::PathBuf;

use rusqlite::{Connection, OptionalExtension};
use serde::Deserialize;
use serde_json::{json, Value};
use tenon_agent::ids;
use tenon_agent::store::{Publish, Store, StoreError};
use tenon_engine::context::instructions::{load, Lookup};
use tenon_engine::context::{chat_display, Asking, Environment, Reference, Skill, Source};
use tenon_engine::json::stringify;

#[derive(Deserialize)]
struct Named {
    name: String,
    description: String,
    #[serde(default)]
    path: String,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Step {
    now: i64,
    date: String,
    files: BTreeMap<String, Value>,
    directory: String,
    project: String,
    delegate: bool,
    project_files: bool,
    git: bool,
    skills: Option<Vec<Named>>,
    references: Vec<Named>,
    compaction: bool,
    snapshot: Option<String>,
}

#[derive(Deserialize)]
struct Case {
    steps: Vec<Step>,
    results: Vec<Value>,
    messages: Vec<String>,
}

struct Root(PathBuf);

impl Root {
    fn new() -> Self {
        let path = std::env::temp_dir().join(ids::ascending("tenon-context"));
        fs::create_dir_all(&path).unwrap();
        let root = Self(fs::canonicalize(path).unwrap());
        for folder in ["work/app/deep", "work/app/..odd", "other", "linked/sub"] {
            fs::create_dir_all(root.0.join(folder)).unwrap();
        }
        root
    }

    fn at(&self, target: &str) -> PathBuf {
        self.0.join(target.trim_start_matches('/'))
    }

    fn text(&self, target: &str) -> String {
        self.at(target).to_str().unwrap().to_owned()
    }

    fn name(&self) -> &str {
        self.0.to_str().unwrap()
    }

    fn plain(&self, text: &str) -> String {
        let chat = chat_display(Asking::QuestionTool);
        let quoted = stringify(&chat.clone().into());
        text.replace(&chat, "$CHAT")
            .replace(&quoted[1..quoted.len() - 1], "$CHAT")
            .replace(&"x".repeat(262144), "$LONG")
            .replace(self.name(), "$ROOT")
    }

    fn place(&self, target: &str, entry: &Value) {
        let file = self.at(target);
        match fs::symlink_metadata(&file) {
            Ok(meta) if meta.is_dir() => fs::remove_dir_all(&file).unwrap(),
            Ok(_) => fs::remove_file(&file).unwrap(),
            Err(_) => {}
        }
        if entry.is_null() {
            return;
        }
        fs::create_dir_all(file.parent().unwrap()).unwrap();
        if let Some(text) = entry.as_str() {
            fs::write(file, text.replace("$ROOT", self.name())).unwrap();
        } else if let Some(size) = entry["size"].as_u64() {
            fs::write(file, "x".repeat(size as usize)).unwrap();
        } else if let Some(hex) = entry["hex"].as_str() {
            let bytes = (0..hex.len()).step_by(2);
            let bytes = bytes.map(|at| u8::from_str_radix(&hex[at..at + 2], 16).unwrap());
            fs::write(file, bytes.collect::<Vec<_>>()).unwrap();
        } else if let Some(link) = entry["link"].as_str() {
            std::os::unix::fs::symlink(self.at(link), file).unwrap();
        } else {
            fs::create_dir(file).unwrap();
        }
    }

    fn sources(&self, step: &Step) -> Vec<Source> {
        let directory = self.text(&step.directory);
        let project = self.text(&step.project);
        let lookup = Lookup {
            directory: &directory,
            project: &project,
            config: &self.at("config"),
            data: &self.at("data"),
            delegate: step.delegate,
            project_files: step.project_files,
        };
        let mut sources = vec![
            Source::environment(&Environment {
                directory: &directory,
                workspace: &project,
                git: step.git,
                platform: "$PLATFORM",
            }),
            Source::date(&step.date),
            Source::chat_display(),
        ];
        sources.extend(Source::instructions(load(&lookup)));
        if let Some(skills) = &step.skills {
            let skills = skills.iter().map(|skill| Skill {
                name: skill.name.clone(),
                description: skill.description.clone(),
            });
            sources.push(Source::skills(skills.collect()));
        }
        let references = step.references.iter().map(|reference| Reference {
            name: reference.name.clone(),
            path: reference.path.clone(),
            description: reference.description.clone(),
        });
        sources.extend(Source::references(references.collect()));
        sources
    }
}

impl Drop for Root {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.0);
    }
}

fn open(schema: &[String]) -> Store {
    let store = Store::new(Connection::open_in_memory().unwrap()).unwrap();
    for statement in schema {
        store.connection().execute(statement, []).unwrap();
    }
    let thread = "INSERT INTO session (id, project_id, slug, directory, title, version, time_created, time_updated)
        VALUES ('ses_one', 'project', '', '', '', '', 1, 1)";
    store.connection().execute(thread, []).unwrap();
    let first = "INSERT INTO event_sequence (aggregate_id, seq) VALUES ('ses_one', 0)";
    store.connection().execute(first, []).unwrap();
    store
}

fn run(store: &mut Store, root: &Root, step: &Step) -> Value {
    for (target, entry) in &step.files {
        root.place(target, entry);
    }
    if let Some(snapshot) = &step.snapshot {
        let statement = "UPDATE session_context_epoch SET snapshot = ?";
        store.connection().execute(statement, [snapshot]).unwrap();
    }
    if step.compaction {
        let data = json!({
            "timestamp": step.now, "sessionID": "ses_one", "messageID": ids::ascending("msg"),
            "reason": "auto", "text": "", "recent": "",
        });
        let kind = "session.next.compaction.ended";
        store
            .publish(kind, data, Publish::default(), step.now)
            .unwrap();
    }
    let prepared = store.prepare_context("ses_one", &root.sources(step), step.now);
    let snapshot: Option<String> = store
        .connection()
        .query_row("SELECT snapshot FROM session_context_epoch", [], |row| {
            row.get(0)
        })
        .optional()
        .unwrap();
    let snapshot = snapshot.map(|text| root.plain(&text));
    match prepared {
        Ok(prepared) => json!({
            "baseline": root.plain(&prepared.baseline),
            "seq": prepared.baseline_seq,
            "snapshot": snapshot,
        }),
        Err(StoreError::ContextBlocked(keys)) => {
            json!({ "error": keys.join(","), "snapshot": snapshot })
        }
        Err(StoreError::InvalidRow { .. }) => json!({ "error": "failed", "snapshot": snapshot }),
        Err(error) => panic!("{error}"),
    }
}

fn assert_cases(source: &str) -> usize {
    let threads = include_str!("../../core/test/fixtures/thread-events.jsonl");
    let setup: Value = serde_json::from_str(threads.lines().next().unwrap()).unwrap();
    let schema: Vec<String> = serde_json::from_value(setup["schema"].clone()).unwrap();
    let mut lines = source.lines();
    let guidance: Vec<String> = serde_json::from_str(lines.next().unwrap()).unwrap();
    let asking = [Asking::AskUserTool, Asking::QuestionTool, Asking::InReply];
    assert_eq!(guidance, asking.map(chat_display));
    let mut count = 0;
    for (index, line) in lines.enumerate() {
        let case: Case = serde_json::from_str(line).unwrap();
        let root = Root::new();
        let mut store = open(&schema);
        for (at, (step, expected)) in case.steps.iter().zip(&case.results).enumerate() {
            assert_eq!(
                &run(&mut store, &root, step),
                expected,
                "case {index} step {at}"
            );
            count += 1;
        }
        let messages = store.context("ses_one").unwrap();
        let messages = messages
            .iter()
            .filter(|entry| entry.message["type"] == "system");
        let messages = messages.map(|entry| root.plain(entry.message["text"].as_str().unwrap()));
        assert_eq!(messages.collect::<Vec<_>>(), case.messages, "case {index}");
    }
    count
}

#[test]
fn builds_system_context_like_the_server() {
    let source = include_str!("../../core/test/fixtures/context-steps.jsonl");
    assert!(assert_cases(source) >= 300);
}
