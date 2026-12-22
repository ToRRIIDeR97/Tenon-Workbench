pub mod instructions;

use serde_json::{json, Map, Value};

use crate::collate;
use crate::sessions::Shape::{List, Map as Record, Object, Text};
use crate::sessions::{accept, maybe, need, Shape};
use instructions::File;

const CHAT_DISPLAY: &str = include_str!("chat-display.txt");
const ASK: &str = "When you are unsure and the choice matters, ask the user instead of guessing: ";

static FILE: Shape = Object(&[need("path", Text), need("content", Text)]);
static SKILL: Shape = Object(&[need("name", Text), need("description", Text)]);
static REFERENCE: Shape = Object(&[
    need("name", Text),
    need("path", Text),
    maybe("description", Text),
]);
static STORED: Shape = Object(&[need("value", Shape::Any), maybe("removed", Text)]);
static SNAPSHOT: Shape = Record(&STORED);

pub type Snapshot = Map<String, Value>;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Asking {
    AskUserTool,
    QuestionTool,
    InReply,
}

pub fn chat_display(asking: Asking) -> String {
    let how = match asking {
        Asking::AskUserTool => "call the `ask_user` tool on the `tenon` MCP server.",
        Asking::QuestionTool => "use the `question` tool.",
        Asking::InReply => "put the question in your reply and wait for the answer.",
    };
    format!("{ASK}{how}\n\n{}", CHAT_DISPLAY.trim_end())
}

#[derive(Clone, Debug)]
pub struct Environment<'a> {
    pub directory: &'a str,
    pub workspace: &'a str,
    pub git: bool,
    pub platform: &'a str,
}

#[derive(Clone, Debug)]
pub struct Reference {
    pub name: String,
    pub path: String,
    pub description: String,
}

#[derive(Clone, Debug)]
pub struct Skill {
    pub name: String,
    pub description: String,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum Kind {
    Environment,
    Date,
    ChatDisplay,
    Instructions,
    Skills,
    References,
}

#[derive(Clone, Debug)]
pub struct Source {
    kind: Kind,
    value: Option<Value>,
}

fn lines(items: &Value, tag: &str, keys: &[&str]) -> Vec<String> {
    let mut lines = vec![format!("<available_{tag}s>")];
    for item in items.as_array().into_iter().flatten() {
        lines.push(format!("  <{tag}>"));
        for key in keys {
            if let Some(text) = item.get(key).and_then(Value::as_str) {
                lines.push(format!("    <{key}>{text}</{key}>"));
            }
        }
        lines.push(format!("  </{tag}>"));
    }
    lines.push(format!("</available_{tag}s>"));
    lines
}

impl Source {
    pub fn environment(environment: &Environment) -> Self {
        let text = [
            "<env>".to_owned(),
            format!("  Working directory: {}", environment.directory),
            format!("  Workspace root folder: {}", environment.workspace),
            format!(
                "  Is directory a git repo: {}",
                if environment.git { "yes" } else { "no" }
            ),
            format!("  Platform: {}", environment.platform),
            "</env>".to_owned(),
        ]
        .join("\n");
        Self::available(Kind::Environment, text.into())
    }

    pub fn date(date: &str) -> Self {
        Self::available(Kind::Date, date.into())
    }

    pub fn chat_display() -> Self {
        Self::available(Kind::ChatDisplay, chat_display(Asking::QuestionTool).into())
    }

    pub fn instructions(files: Option<Vec<File>>) -> Option<Self> {
        let files = files.map(|files| {
            files
                .into_iter()
                .map(|file| json!({ "path": file.path, "content": file.content }))
                .collect::<Vec<_>>()
        });
        if files.as_ref().is_some_and(Vec::is_empty) {
            return None;
        }
        Some(Self {
            kind: Kind::Instructions,
            value: files.map(Value::Array),
        })
    }

    pub fn skills(mut skills: Vec<Skill>) -> Self {
        skills.sort_by(|left, right| collate::compare_str(&left.name, &right.name));
        let skills = skills
            .into_iter()
            .map(|skill| json!({ "name": skill.name, "description": skill.description }));
        Self::available(Kind::Skills, skills.collect())
    }

    pub fn references(mut references: Vec<Reference>) -> Option<Self> {
        if references.is_empty() {
            return None;
        }
        references.sort_by(|left, right| collate::compare_str(&left.name, &right.name));
        let references = references.into_iter().map(|reference| {
            json!({
                "name": reference.name,
                "path": reference.path,
                "description": reference.description,
            })
        });
        Some(Self::available(Kind::References, references.collect()))
    }

    fn available(kind: Kind, value: Value) -> Self {
        Self {
            kind,
            value: Some(value),
        }
    }

    pub fn key(&self) -> &'static str {
        match self.kind {
            Kind::Environment => "core/environment",
            Kind::Date => "core/date",
            Kind::ChatDisplay => "core/chat-display",
            Kind::Instructions => "core/instructions",
            Kind::Skills => "core/skill-guidance",
            Kind::References => "core/reference-guidance",
        }
    }

    fn decode(&self, stored: &Value) -> Option<Value> {
        let shape = match self.kind {
            Kind::Environment | Kind::Date | Kind::ChatDisplay => Text,
            Kind::Instructions => List(&FILE),
            Kind::Skills => List(&SKILL),
            Kind::References => List(&REFERENCE),
        };
        accept(stored.clone(), &shape)
    }
}

fn baseline(kind: Kind, value: &Value) -> String {
    let text = value.as_str().unwrap_or_default();
    match kind {
        Kind::Environment => format!(
            "Here is some useful information about the environment you are running in:\n{text}"
        ),
        Kind::Date => format!("Today's date: {text}"),
        Kind::ChatDisplay => text.to_owned(),
        Kind::Instructions => value
            .as_array()
            .into_iter()
            .flatten()
            .map(|file| {
                let text = |key: &str| file[key].as_str().unwrap_or_default();
                format!("Instructions from: {}\n{}", text("path"), text("content"))
            })
            .collect::<Vec<_>>()
            .join("\n\n"),
        Kind::Skills => {
            let mut text = vec![
                "Skills provide specialized instructions and workflows for specific tasks."
                    .to_owned(),
                "Use the skill tool to load a skill when a task matches its description."
                    .to_owned(),
            ];
            if value.as_array().is_some_and(Vec::is_empty) {
                text.push("No skills are currently available.".into());
            } else {
                text.extend(lines(value, "skill", &["name", "description"]));
            }
            text.join("\n")
        }
        Kind::References => {
            let mut text = vec![
                "Project references provide additional directories that can be accessed when relevant."
                    .to_owned(),
            ];
            text.extend(lines(value, "reference", &["name", "path", "description"]));
            text.join("\n")
        }
    }
}

fn update(kind: Kind, value: &Value) -> String {
    let text = value.as_str().unwrap_or_default();
    match kind {
        Kind::Environment => format!("The environment you are running in is now:\n{text}"),
        Kind::Date => format!("Today's date is now: {text}"),
        Kind::ChatDisplay => text.to_owned(),
        Kind::Instructions => format!(
            "These instructions replace all previously loaded ambient instructions.\n\n{}",
            baseline(kind, value)
        ),
        Kind::Skills => format!(
            "The available skills have changed. This list supersedes the previous available skills list.\n{}",
            baseline(kind, value)
        ),
        Kind::References => format!(
            "The available project references have changed. This list supersedes the previous reference list.\n{}",
            baseline(kind, value)
        ),
    }
}

fn snapshot(kind: Kind, value: &Value) -> Value {
    let removed = match kind {
        Kind::Environment | Kind::Date | Kind::ChatDisplay => return json!({ "value": value }),
        Kind::Instructions => "Previously loaded instructions no longer apply.",
        Kind::Skills => {
            "Skill guidance is no longer available. Do not use any previously listed skill."
        }
        Kind::References => {
            "Project reference guidance is no longer available. Do not use previously listed references."
        }
    };
    json!({ "value": value, "removed": removed })
}

#[derive(Clone, Debug, PartialEq)]
pub struct Generation {
    pub baseline: String,
    pub snapshot: Snapshot,
}

#[derive(Clone, Debug, PartialEq)]
pub enum Reconciled {
    Unchanged,
    Updated { text: String, snapshot: Snapshot },
    Replaced(Generation),
    Blocked,
}

fn is_key(key: &str) -> bool {
    let start = |part: &str| {
        part.starts_with(|letter: char| letter.is_ascii_lowercase() || letter.is_ascii_digit())
    };
    let rest = |part: &str, more: &str| {
        part.chars().all(|letter| {
            letter.is_ascii_lowercase() || letter.is_ascii_digit() || more.contains(letter)
        })
    };
    key.split_once('/').is_some_and(|(space, name)| {
        start(space) && start(name) && rest(space, "._-") && rest(name, "._/-")
    })
}

pub fn decode_snapshot(value: Value) -> Option<Snapshot> {
    let Value::Object(snapshot) = accept(value, &SNAPSHOT)? else {
        return None;
    };
    let valid = snapshot
        .iter()
        .all(|(key, source)| is_key(key) && source.get("removed").is_none_or(|text| text != ""));
    valid.then_some(snapshot)
}

fn generation(sources: &[Source]) -> Generation {
    let available = || {
        sources
            .iter()
            .filter_map(|source| Some((source, source.value.as_ref()?)))
    };
    Generation {
        baseline: available()
            .map(|(source, value)| baseline(source.kind, value))
            .collect::<Vec<_>>()
            .join("\n\n"),
        snapshot: available()
            .map(|(source, value)| (source.key().to_owned(), snapshot(source.kind, value)))
            .collect(),
    }
}

pub fn initialize(sources: &[Source]) -> Result<Generation, Vec<&'static str>> {
    let unavailable: Vec<_> = sources
        .iter()
        .filter(|source| source.value.is_none())
        .map(Source::key)
        .collect();
    if unavailable.is_empty() {
        Ok(generation(sources))
    } else {
        Err(unavailable)
    }
}

pub fn replace(sources: &[Source], previous: &Snapshot) -> Reconciled {
    let blocked = |source: &Source| source.value.is_none() && previous.contains_key(source.key());
    if sources.iter().any(blocked) {
        return Reconciled::Blocked;
    }
    Reconciled::Replaced(generation(sources))
}

pub fn reconcile(sources: &[Source], previous: &Snapshot) -> Reconciled {
    let mut next = Snapshot::new();
    let mut updates = Vec::new();
    for source in sources {
        let key = source.key();
        let stored = previous.get(key);
        let (Some(value), Some(kept)) = (&source.value, stored) else {
            if let Some(value) = &source.value {
                updates.push(baseline(source.kind, value));
                next.insert(key.into(), snapshot(source.kind, value));
            } else if let Some(kept) = stored {
                next.insert(key.into(), kept.clone());
            }
            continue;
        };
        let Some(before) = source.decode(&kept["value"]) else {
            return replace(sources, previous);
        };
        if before == *value {
            next.insert(key.into(), kept.clone());
        } else {
            updates.push(update(source.kind, value));
            next.insert(key.into(), snapshot(source.kind, value));
        }
    }
    let mut gone: Vec<_> = previous
        .iter()
        .filter(|(key, _)| sources.iter().all(|source| source.key() != key.as_str()))
        .collect();
    gone.sort_by_key(|(key, _)| *key);
    for (_, stored) in gone {
        let Some(removed) = stored.get("removed").and_then(Value::as_str) else {
            return replace(sources, previous);
        };
        updates.push(removed.to_owned());
    }
    if updates.is_empty() {
        return Reconciled::Unchanged;
    }
    Reconciled::Updated {
        text: updates.join("\n\n"),
        snapshot: next,
    }
}
