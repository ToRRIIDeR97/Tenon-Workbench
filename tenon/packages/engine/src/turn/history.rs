use std::cmp::Ordering;

use serde_json::Value;

use super::{truthy, Fields, Model};

const COMPACTION_BUFFER: f64 = 20_000.0;

pub fn is_error(error: &Value, name: &str) -> bool {
    error["name"] == name
}

fn is(message: &Value, role: &str) -> bool {
    message["info"]["role"] == role
}

fn parts(message: &Value) -> impl Iterator<Item = &Value> {
    message["parts"].as_array().into_iter().flatten()
}

fn compaction(message: &Value) -> Option<&Value> {
    parts(message).find(|part| part["type"] == "compaction")
}

#[derive(Default)]
pub struct Scan {
    newest_first: Vec<Value>,
    completed: Vec<String>,
    retain: Option<String>,
}

impl Scan {
    pub fn push(&mut self, message: Value) -> bool {
        let id = message["info"]["id"]
            .as_str()
            .unwrap_or_default()
            .to_owned();
        let done = self.is_last(&message, &id);
        self.newest_first.push(message);
        done
    }

    fn is_last(&mut self, message: &Value, id: &str) -> bool {
        if let Some(retain) = &self.retain {
            return id == retain;
        }
        let info = &message["info"];
        if is(message, "user") && self.completed.iter().any(|known| known == id) {
            let Some(part) = compaction(message) else {
                return false;
            };
            let Some(tail) = part["tail_start_id"]
                .as_str()
                .filter(|tail| !tail.is_empty())
            else {
                return true;
            };
            self.retain = Some(tail.to_owned());
            return id == tail;
        }
        let finished = truthy(&info["summary"]) && truthy(&info["finish"]);
        if is(message, "assistant") && finished && !truthy(&info["error"]) {
            self.completed
                .extend(info["parentID"].as_str().map(str::to_owned));
        }
        false
    }

    pub fn finish(self) -> Vec<Value> {
        let mut messages = self.newest_first;
        messages.reverse();
        let tail = |message: &Value| {
            let mut found = parts(message).filter(|part| part["type"] == "compaction");
            found.find_map(|part| part["tail_start_id"].as_str().map(str::to_owned))
        };
        let Some((at, tail)) = messages
            .iter()
            .enumerate()
            .rev()
            .filter(|(_, message)| is(message, "user"))
            .find_map(|(at, message)| Some((at, tail(message)?)))
        else {
            return messages;
        };
        let parent = &messages[at]["info"]["id"];
        let summary = messages.iter().skip(at + 1).position(|message| {
            is(message, "assistant")
                && truthy(&message["info"]["summary"])
                && message["info"]["parentID"] == *parent
        });
        let start = messages
            .iter()
            .position(|message| !tail.is_empty() && message["info"]["id"] == tail.as_str());
        if let (Some(summary), Some(start)) = (summary, start.filter(|&start| start < at)) {
            messages[start..=at + 1 + summary].rotate_left(at - start);
            messages.drain(..start);
        }
        messages
    }
}

pub fn without_compacted(newest_first: impl IntoIterator<Item = Value>) -> Vec<Value> {
    let mut scan = Scan::default();
    for message in newest_first {
        if scan.push(message) {
            break;
        }
    }
    scan.finish()
}

#[derive(Default)]
pub struct Latest<'a> {
    pub user: Option<&'a Value>,
    pub assistant: Option<&'a Value>,
    pub finished: Option<&'a Value>,
    pub tasks: Vec<&'a Value>,
}

fn is_after(info: &Value, other: Option<&Value>) -> bool {
    let Some(other) = other else { return true };
    let created = |info: &Value| info["time"]["created"].as_f64().unwrap_or(f64::NAN);
    let id = |info: &Value| info["id"].as_str().unwrap_or_default().to_owned();
    match created(info).partial_cmp(&created(other)) {
        Some(Ordering::Equal) => id(info) > id(other),
        order => order == Some(Ordering::Greater),
    }
}

pub fn latest(messages: &[Value]) -> Latest<'_> {
    let mut latest = Latest::default();
    for message in messages {
        let info = &message["info"];
        if is(message, "user") && is_after(info, latest.user) {
            latest.user = Some(info);
        }
        if is(message, "assistant") {
            if is_after(info, latest.assistant) {
                latest.assistant = Some(info);
            }
            if truthy(&info["finish"]) && is_after(info, latest.finished) {
                latest.finished = Some(info);
            }
        }
    }
    let finished = latest.finished;
    let open = messages
        .iter()
        .filter(|message| finished.is_none() || is_after(&message["info"], finished));
    latest.tasks = open
        .flat_map(parts)
        .filter(|part| part["type"] == "compaction" || part["type"] == "subtask")
        .collect();
    latest
}

pub fn usable(compaction: Option<&Fields>, model: &Model, most_output: Option<f64>) -> f64 {
    if model.limit.context == 0.0 {
        return 0.0;
    }
    let output = model.max_output_tokens(most_output);
    match model.limit.input.filter(|&input| input != 0.0) {
        Some(input) => {
            let reserved = compaction.and_then(|config| config.get("reserved")?.as_f64());
            (input - reserved.unwrap_or(output.min(COMPACTION_BUFFER))).max(0.0)
        }
        None => (model.limit.context - output).max(0.0),
    }
}

pub fn is_overflow(
    compaction: Option<&Fields>,
    tokens: &Value,
    model: &Model,
    most_output: Option<f64>,
) -> bool {
    let off = compaction.is_some_and(|config| config.get("auto") == Some(&Value::Bool(false)));
    if off || model.limit.context == 0.0 {
        return false;
    }
    let number = |value: &Value| value.as_f64().unwrap_or(0.0);
    let count = match number(&tokens["total"]) {
        0.0 => {
            number(&tokens["input"])
                + number(&tokens["output"])
                + number(&tokens["cache"]["read"])
                + number(&tokens["cache"]["write"])
        }
        total => total,
    };
    count >= usable(compaction, model, most_output)
}
