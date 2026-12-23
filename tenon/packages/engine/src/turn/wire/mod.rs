mod anthropic;
mod calls;
mod compatible;
mod google;
mod openai;
pub mod prompt;

use std::collections::{HashMap, HashSet};

use serde_json::{json, Map, Value};

use super::failure::{Call, Problem};
use super::{Fields, Model};
use crate::json::{js_trim, stringify};
use crate::llm::{parse, Event, FinishReason, ToolResult, Usage};
use crate::sessions::{accept, Shape};

pub use google::Cloud;
pub use openai::responses::Host;

pub type Fresh = Box<dyn FnMut() -> String + Send>;

pub struct Ask<'a> {
    pub model: &'a Model,
    pub prompt: &'a [Value],
    pub tools: &'a [Value],
    pub tool_choice: Option<&'a str>,
    pub max_output_tokens: Option<f64>,
    pub temperature: Option<f64>,
    pub top_p: Option<f64>,
    pub top_k: Option<f64>,
    pub include_usage: bool,
    pub beta: &'a str,
    pub options: &'a Fields,
}

pub struct Made {
    pub body: String,
    pub headers: Vec<(String, String)>,
}

#[derive(Debug, Clone, PartialEq)]
pub enum Broken {
    Event(Value),
    Text(String),
    Stream(&'static str),
    Refused {
        message: String,
        status: Option<u16>,
        body: String,
        retryable: bool,
    },
}

impl Broken {
    pub fn problem<'a>(&'a self, url: &'a str, headers: Option<&'a Value>) -> Problem<'a> {
        match self {
            Broken::Event(event) => Problem::Event(event),
            Broken::Text(message) => Problem::Other(message),
            Broken::Stream(message) => Problem::BrokenStream(message),
            Broken::Refused {
                message,
                status,
                body,
                retryable,
            } => Problem::Call(Call {
                message,
                url,
                status: *status,
                headers,
                body: Some(body),
                retryable: *retryable,
            }),
        }
    }

    fn at_opening(self) -> Broken {
        let error = match self {
            Broken::Event(event) => event,
            Broken::Text(message) => json!({ "message": message }),
            other => return other,
        };
        let busy = error["type"] == "overloaded_error";
        Broken::Refused {
            message: error["message"].as_str().unwrap_or_default().to_owned(),
            status: Some(if busy { 529 } else { 500 }),
            body: stringify(&error),
            retryable: busy,
        }
    }
}

trait Format: Send {
    fn frame(&mut self, value: Value, step: &mut Step) -> Result<(), Broken>;
    fn end(&mut self, step: &mut Step) -> Result<(), Broken>;

    fn refuses_at_opening(&self) -> bool {
        false
    }

    fn fails_midway(&self) -> bool {
        false
    }

    fn continuation(&mut self) -> Option<String> {
        None
    }
}

#[derive(Debug, Clone, Copy, PartialEq)]
pub enum Wire {
    Anthropic,
    AnthropicOnVertex,
    Compatible(compatible::Service),
    Google(Cloud),
    OpenAiChat,
    Responses(Host),
}

impl Wire {
    pub fn from_npm(npm: &str) -> Option<Wire> {
        match npm {
            "@ai-sdk/anthropic" => Some(Wire::Anthropic),
            "@ai-sdk/openai" => Some(Wire::Responses(Host::OpenAi)),
            "@ai-sdk/google" => Some(Wire::Google(Cloud::Gemini)),
            "@ai-sdk/google-vertex" => Some(Wire::Google(Cloud::Vertex)),
            "@ai-sdk/google-vertex/anthropic" => Some(Wire::AnthropicOnVertex),
            "@ai-sdk/azure" => Some(Wire::Responses(Host::Azure)),
            _ => compatible::Service::from_npm(npm).map(Wire::Compatible),
        }
    }

    pub fn base_url(self) -> Option<&'static str> {
        match self {
            Wire::Anthropic => Some("https://api.anthropic.com/v1"),
            Wire::Compatible(service) => service.base_url(),
            Wire::Responses(Host::OpenAi) => Some("https://api.openai.com/v1"),
            Wire::Google(Cloud::Gemini) => Some("https://generativelanguage.googleapis.com/v1beta"),
            Wire::AnthropicOnVertex
            | Wire::Google(Cloud::Vertex)
            | Wire::OpenAiChat
            | Wire::Responses(_) => None,
        }
    }

    pub fn path(self, model: &str) -> String {
        let fixed = match self {
            Wire::Anthropic => "/messages",
            Wire::AnthropicOnVertex => return format!("/{model}:streamRawPredict"),
            Wire::Compatible(service) => service.path(),
            Wire::Google(_) => {
                let folder = if model.contains('/') { "" } else { "models/" };
                return format!("/{folder}{model}:streamGenerateContent?alt=sse");
            }
            Wire::OpenAiChat => "/chat/completions",
            Wire::Responses(_) => "/responses",
        };
        fixed.to_owned()
    }

    pub fn continued(self, body: &str, token: &str) -> Option<String> {
        match self {
            Wire::Google(_) => google::continued(body, token),
            _ => None,
        }
    }

    pub fn request(self, ask: &Ask) -> Result<Made, String> {
        match self {
            Wire::Anthropic => anthropic::request(ask, false),
            Wire::AnthropicOnVertex => anthropic::request(ask, true),
            Wire::Google(cloud) => google::request(cloud, ask),
            Wire::Compatible(service) => compatible::request(service, ask),
            Wire::OpenAiChat => openai::chat::request(ask),
            Wire::Responses(host) => openai::responses::request(host, ask),
        }
    }

    pub fn reader(self, ask: &Ask, tools: Vec<String>, fresh: Fresh) -> Reader {
        let format: Box<dyn Format> = match self {
            Wire::Anthropic | Wire::AnthropicOnVertex => Box::new(anthropic::Stream::default()),
            Wire::Google(cloud) => Box::new(google::Stream::new(cloud, ask, fresh)),
            Wire::Compatible(service) => Box::new(compatible::Stream::new(service, ask, fresh)),
            Wire::OpenAiChat => Box::new(openai::chat::Stream::new(fresh)),
            Wire::Responses(host) => Box::new(openai::responses::Stream::new(host, ask)),
        };
        Reader {
            step: Step::new(tools, ask.model.provider_id.contains("github-copilot")),
            format,
        }
    }

    pub fn refused(self, status: u16, reason: &str, body: &str) -> Broken {
        let said = read(body).ok().and_then(|value| match self {
            Wire::Anthropic | Wire::AnthropicOnVertex => anthropic::refusal(value),
            Wire::Google(_) => google::refusal(value),
            Wire::Compatible(service) => compatible::refusal(service, value),
            Wire::OpenAiChat | Wire::Responses(_) => openai::refusal(value),
        });
        Broken::Refused {
            message: said.unwrap_or_else(|| reason.to_owned()),
            status: Some(status),
            body: body.to_owned(),
            retryable: matches!(status, 408 | 409 | 429) || status >= 500,
        }
    }
}

pub struct Reader {
    step: Step,
    format: Box<dyn Format>,
}

impl Reader {
    pub fn take(&mut self) -> Vec<Event> {
        std::mem::take(&mut self.step.events)
    }

    pub fn frame(&mut self, frame: &str) -> Result<(), Broken> {
        let value = read(frame);
        self.step.raw(value.as_ref().unwrap_or(&Value::Null));
        let done = match value {
            Ok(value) => self.format.frame(value, &mut self.step),
            Err(message) => Err(Broken::Text(message)),
        };
        done.map_err(|broken| {
            let opening = self.step.parts == 0 && self.step.raws < 2;
            let broken = match self.format.refuses_at_opening() && opening {
                true => broken.at_opening(),
                false => broken,
            };
            match broken {
                Broken::Refused {
                    status: Some(_), ..
                } if !self.format.fails_midway() => self.step.events.clear(),
                _ => self.step.start(),
            }
            broken
        })
    }

    pub fn continuation(&mut self) -> Option<String> {
        self.format.continuation()
    }

    pub fn end(&mut self) -> Result<(), Broken> {
        let ended = self.format.end(&mut self.step);
        self.step.start();
        ended?;
        self.step.close()
    }
}

fn valid(value: &Value, shape: &Shape) -> Result<Value, Broken> {
    accept(value.clone(), shape).ok_or_else(|| {
        let text = stringify(value);
        Broken::Text(format!("Type validation failed: Value: {text}."))
    })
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

    fn known(&self, id: &str, kind: &str) -> Result<(), Broken> {
        if self.open.values().any(|known| known == id) {
            return Ok(());
        }
        Err(Broken::Event(format!("{kind} part {id} not found").into()))
    }

    fn end(&mut self, id: &str) {
        self.open.retain(|_, known| known != id);
    }
}

pub struct Step {
    tools: Vec<String>,
    started: bool,
    texts: Ids,
    first_text: Option<(String, Option<Value>)>,
    reasonings: Ids,
    names: HashMap<String, String>,
    events: Vec<Event>,
    copilot: bool,
    spent: Option<Value>,
    raws: usize,
    parts: usize,
    produced: bool,
    finish: Option<Finish>,
}

struct Finish {
    reason: FinishReason,
    raw: Option<String>,
    usage: Usage,
    metadata: Value,
}

impl Step {
    pub fn new(tools: Vec<String>, copilot: bool) -> Step {
        Step {
            tools,
            started: false,
            texts: Ids::default(),
            first_text: None,
            reasonings: Ids::default(),
            names: HashMap::new(),
            events: Vec::new(),
            copilot,
            spent: None,
            raws: 0,
            parts: 0,
            produced: false,
            finish: None,
        }
    }

    fn raw(&mut self, value: &Value) {
        if !self.copilot {
            return;
        }
        self.raws += 1;
        self.open();
        let usage = value.get("copilot_usage").filter(|usage| !usage.is_null());
        let usage = usage.unwrap_or(&value["response"]["copilot_usage"]);
        let total = &usage["total_nano_aiu"];
        if total.as_f64().is_some_and(|total| total >= 0.0) {
            self.spent = Some(total.clone());
        }
    }

    fn start(&mut self) {
        self.parts += 1;
        self.open();
    }

    fn open(&mut self) {
        if !std::mem::replace(&mut self.started, true) {
            self.events.push(Event::StepStart { index: 0 });
        }
    }

    fn push(&mut self, event: Event) {
        self.start();
        self.produced = true;
        self.events.push(event);
    }

    fn text_start(&mut self, id: &str, metadata: Option<Value>) {
        let id = self.texts.start(id);
        self.first_text.get_or_insert_with(|| (id.clone(), None));
        self.push(Event::TextStart {
            id,
            provider_metadata: metadata,
        });
    }

    fn text(&mut self, id: &str, text: &str, mut metadata: Option<Value>) -> Result<(), Broken> {
        if text.is_empty() && metadata.is_none() {
            return Ok(());
        }
        let id = self.texts.of(id);
        let (first, latest) = self.first_text.get_or_insert_with(|| (id.clone(), None));
        if *first == id {
            metadata = metadata.or_else(|| latest.clone());
            latest.clone_from(&metadata);
        }
        self.push(Event::TextDelta {
            id: id.clone(),
            text: text.to_owned(),
            provider_metadata: metadata,
        });
        self.texts.known(&id, "text")
    }

    fn text_end(&mut self, id: &str, metadata: Option<Value>) -> Result<(), Broken> {
        let id = self.texts.of(id);
        let known = self.texts.known(&id, "text");
        self.texts.end(&id);
        self.push(Event::TextEnd {
            id,
            provider_metadata: metadata,
        });
        known
    }

    fn reasoning_start(&mut self, id: &str, metadata: Option<Value>) {
        let id = self.reasonings.start(id);
        self.push(Event::ReasoningStart {
            id,
            provider_metadata: metadata,
        });
    }

    fn reasoning(&mut self, id: &str, text: &str, metadata: Option<Value>) -> Result<(), Broken> {
        let id = self.reasonings.of(id);
        self.push(Event::ReasoningDelta {
            id: id.clone(),
            text: text.to_owned(),
            provider_metadata: metadata,
        });
        self.reasonings.known(&id, "reasoning")
    }

    fn reasoning_end(&mut self, id: &str, metadata: Option<Value>) -> Result<(), Broken> {
        let id = self.reasonings.of(id);
        let known = self.reasonings.known(&id, "reasoning");
        self.reasonings.end(&id);
        self.push(Event::ReasoningEnd {
            id,
            provider_metadata: metadata,
        });
        known
    }

    fn input_start(&mut self, id: &str, name: &str, metadata: Option<Value>) {
        self.names.insert(id.to_owned(), name.to_owned());
        self.push(Event::ToolInputStart {
            id: id.to_owned(),
            name: name.to_owned(),
            provider_metadata: metadata,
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

    fn input_end(&mut self, id: &str, metadata: Option<Value>) {
        self.push(Event::ToolInputEnd {
            id: id.to_owned(),
            name: self.name(id),
            provider_metadata: metadata,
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
            self.names.remove(&id);
            self.push(Event::ToolError { id, name, message });
        }
    }

    fn hosted_call(&mut self, id: &str, name: &str, input: Value, metadata: Option<Value>) {
        self.names.insert(id.to_owned(), name.to_owned());
        self.push(Event::ToolCall {
            id: id.to_owned(),
            name: name.to_owned(),
            input,
            provider_executed: Some(true),
            provider_metadata: metadata,
        });
    }

    fn hosted_result(&mut self, id: &str, result: Value, metadata: Option<Value>) {
        let name = self.name(id);
        self.names.remove(id);
        self.push(Event::ToolResult {
            id: id.to_owned(),
            name,
            result: ToolResult {
                kind: "json",
                value: Some(result),
            },
            provider_executed: true,
            provider_metadata: metadata.unwrap_or_default(),
        });
    }

    fn finish(&mut self, reason: FinishReason, raw: Option<&str>, usage: Usage, metadata: Value) {
        self.start();
        self.finish = Some(Finish {
            reason,
            raw: raw.map(str::to_owned),
            usage,
            metadata,
        });
    }

    fn close(&mut self) -> Result<(), Broken> {
        if self.finish.is_none() && !self.produced {
            let message = "No output generated. The model stream ended without a finish chunk.";
            return Err(Broken::Text(message.to_owned()));
        }
        let (reason, usage, mut metadata) = match self.finish.take() {
            Some(finish) if finish.raw.as_deref() == Some("network_error") => {
                return Err(Broken::Stream("Provider finish_reason: network_error"));
            }
            Some(finish) => (finish.reason, Some(finish.usage), finish.metadata),
            None => (FinishReason::Unknown, None, Value::Null),
        };
        if let Some(spent) = self.spent.take() {
            if metadata.is_null() {
                metadata = json!({});
            }
            metadata["copilot"]["totalNanoAiu"] = spent;
        }
        let usage = usage.filter(|usage| *usage != Usage::default());
        self.events.push(Event::StepFinish {
            index: 0,
            reason,
            usage: usage.clone(),
            provider_metadata: Some(metadata).filter(|metadata| !metadata.is_null()),
        });
        self.events.push(Event::Finish {
            reason,
            usage,
            provider_metadata: None,
        });
        Ok(())
    }
}
