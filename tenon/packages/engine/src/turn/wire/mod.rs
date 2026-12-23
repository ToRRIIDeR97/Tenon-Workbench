mod calls;
pub mod compatible;
pub mod prompt;

use std::collections::{HashMap, HashSet};

use serde_json::{json, Map, Value};

use super::failure::Problem;
use super::{Fields, Model};
use crate::json::{js_trim, stringify};
use crate::llm::{parse, Event, FinishReason, Usage};

pub type Fresh = Box<dyn FnMut() -> String + Send>;

pub struct Ask<'a> {
    pub model: &'a Model,
    pub prompt: &'a [Value],
    pub tools: &'a [Value],
    pub tool_choice: Option<&'a str>,
    pub max_output_tokens: Option<f64>,
    pub temperature: Option<f64>,
    pub top_p: Option<f64>,
    pub options: &'a Fields,
}

#[derive(Debug, Clone, PartialEq)]
pub enum Broken {
    Event(Value),
    Text(String),
    Stream(&'static str),
}

impl Broken {
    pub fn problem(&self) -> Problem<'_> {
        match self {
            Broken::Event(event) => Problem::Event(event),
            Broken::Text(message) => Problem::Other(message),
            Broken::Stream(message) => Problem::BrokenStream(message),
        }
    }
}

#[derive(Default)]
struct Draft(Vec<(String, Option<Value>)>);

impl Draft {
    fn set(&mut self, name: &str, value: Option<Value>) {
        match self.0.iter_mut().find(|(known, _)| known == name) {
            Some((_, current)) => *current = value,
            None => self.0.push((name.to_owned(), value)),
        }
    }

    fn done(self) -> Value {
        let present = self.0.into_iter();
        let present = present.filter_map(|(name, value)| Some((name, value?)));
        Value::Object(present.collect::<Map<_, _>>())
    }
}

fn spread(target: &mut Value, extra: &Value) {
    if let (Some(target), Some(extra)) = (target.as_object_mut(), extra.as_object()) {
        for (name, value) in extra {
            target.insert(name.clone(), value.clone());
        }
    }
}

fn unsupported(what: &str) -> String {
    format!("'{what}' functionality not supported.")
}

fn forbidden(value: &Value) -> bool {
    match value {
        Value::Object(map) => {
            map.contains_key("__proto__")
                || map
                    .get("constructor")
                    .is_some_and(|inner| inner.get("prototype").is_some())
                || map.values().any(forbidden)
        }
        Value::Array(items) => items.iter().any(forbidden),
        _ => false,
    }
}

fn read(text: &str) -> Result<Value, String> {
    let fault =
        |reason: &str| format!("JSON parsing failed: Text: {text}.\nError message: {reason}");
    let value = parse(text).ok_or_else(|| fault("JSON Parse error: Invalid JSON"))?;
    if forbidden(&value) {
        return Err(fault("Object contains forbidden prototype property"));
    }
    Ok(value)
}

#[derive(Default)]
struct Ids {
    used: HashSet<String>,
    open: HashMap<String, String>,
}

impl Ids {
    fn start(&mut self, id: &str) -> String {
        let mut unique = id.to_owned();
        let mut suffix = 0;
        while !self.used.insert(unique.clone()) {
            suffix += 1;
            unique = format!("{id}-{suffix}");
        }
        self.open.insert(id.to_owned(), unique.clone());
        unique
    }

    fn of(&self, id: &str) -> String {
        self.open.get(id).map_or(id, String::as_str).to_owned()
    }

    fn end(&mut self, id: &str) -> String {
        self.open.remove(id).unwrap_or_else(|| id.to_owned())
    }
}

pub struct Step {
    tools: Vec<String>,
    started: bool,
    texts: Ids,
    reasonings: Ids,
    names: HashMap<String, String>,
    events: Vec<Event>,
}

impl Step {
    pub fn new(tools: Vec<String>) -> Step {
        Step {
            tools,
            started: false,
            texts: Ids::default(),
            reasonings: Ids::default(),
            names: HashMap::new(),
            events: Vec::new(),
        }
    }

    pub fn take(&mut self) -> Vec<Event> {
        std::mem::take(&mut self.events)
    }

    fn start(&mut self) {
        if !std::mem::replace(&mut self.started, true) {
            self.events.push(Event::StepStart { index: 0 });
        }
    }

    fn push(&mut self, event: Event) {
        self.start();
        self.events.push(event);
    }

    fn text_start(&mut self, id: &str) {
        let id = self.texts.start(id);
        self.push(Event::TextStart { id });
    }

    fn text(&mut self, id: &str, text: &str) {
        let id = self.texts.of(id);
        if !text.is_empty() {
            let text = text.to_owned();
            self.push(Event::TextDelta { id, text });
        }
    }

    fn text_end(&mut self, id: &str) {
        let id = self.texts.end(id);
        self.push(Event::TextEnd { id });
    }

    fn reasoning_start(&mut self, id: &str) {
        let id = self.reasonings.start(id);
        self.push(Event::ReasoningStart {
            id,
            provider_metadata: None,
        });
    }

    fn reasoning(&mut self, id: &str, text: &str) {
        let id = self.reasonings.of(id);
        let text = text.to_owned();
        self.push(Event::ReasoningDelta { id, text });
    }

    fn reasoning_end(&mut self, id: &str) {
        let id = self.reasonings.end(id);
        self.push(Event::ReasoningEnd {
            id,
            provider_metadata: None,
        });
    }

    fn input_start(&mut self, id: &str, name: &str) {
        self.names.insert(id.to_owned(), name.to_owned());
        self.push(Event::ToolInputStart {
            id: id.to_owned(),
            name: name.to_owned(),
            provider_metadata: None,
        });
    }

    fn name(&self, id: &str) -> String {
        self.names
            .get(id)
            .map_or("unknown", String::as_str)
            .to_owned()
    }

    fn input(&mut self, id: &str, text: &str) {
        self.push(Event::ToolInputDelta {
            id: id.to_owned(),
            name: self.name(id),
            text: text.to_owned(),
        });
    }

    fn input_end(&mut self, id: &str) {
        self.push(Event::ToolInputEnd {
            id: id.to_owned(),
            name: self.name(id),
            provider_metadata: None,
        });
    }

    fn known(&self, name: &str) -> bool {
        self.tools.iter().any(|tool| tool == name)
    }

    fn arguments(&self, name: &str, input: &str) -> Result<Value, String> {
        if !self.known(name) {
            let tools = self.tools.join(", ");
            return Err(format!(
                "Model tried to call unavailable tool '{name}'. Available tools: {tools}."
            ));
        }
        if js_trim(input).is_empty() {
            return Ok(json!({}));
        }
        read(input).map_err(|reason| format!("Invalid input for tool {name}: {reason}"))
    }

    fn repaired(&self, name: &str, input: &str) -> Result<(String, Value), String> {
        let error = match self.arguments(name, input) {
            Ok(input) => return Ok((name.to_owned(), input)),
            Err(error) => error,
        };
        let lower = name.to_lowercase();
        if lower != name && self.known(&lower) {
            let input = self.arguments(&lower, input)?;
            return Ok((lower, input));
        }
        let input = stringify(&json!({ "tool": name, "error": error }));
        Ok(("invalid".to_owned(), self.arguments("invalid", &input)?))
    }

    fn call(&mut self, id: &str, name: &str, input: &str, metadata: Option<Value>) {
        let id = id.to_owned();
        let (name, input, error) = match self.repaired(name, input) {
            Ok((name, input)) => (name, input, None),
            Err(error) => {
                let input = read(input).unwrap_or_else(|_| input.into());
                (name.to_owned(), input, Some(error))
            }
        };
        self.names.insert(id.clone(), name.clone());
        self.push(Event::ToolCall {
            id: id.clone(),
            name: name.clone(),
            input,
            provider_executed: None,
            provider_metadata: metadata,
        });
        if let Some(message) = error {
            self.push(Event::ToolError { id, name, message });
        }
    }

    fn finish(
        &mut self,
        reason: FinishReason,
        raw: Option<&str>,
        usage: Option<Usage>,
        metadata: Option<Value>,
    ) -> Result<(), Broken> {
        self.start();
        if raw == Some("network_error") {
            return Err(Broken::Stream("Provider finish_reason: network_error"));
        }
        self.push(Event::StepFinish {
            index: 0,
            reason,
            usage: usage.clone(),
            provider_metadata: metadata,
        });
        self.push(Event::Finish {
            reason,
            usage,
            provider_metadata: None,
        });
        Ok(())
    }
}
