mod anthropic;
pub mod aws;
mod bedrock;
pub mod failure;
mod framing;
mod gemini;
mod lifecycle;
mod openai_chat;
mod openai_responses;
mod overflow;
mod request;
mod tools;
pub mod url;
mod usage;

use std::borrow::Cow;

use serde::Serialize;
use serde_json::{json, Map, Value};

use crate::sessions::{conform, Shape};
pub use framing::{AwsEventStream, Framing, Sse};
pub use overflow::is_context_overflow;
pub use request::{body, openai_defaults, resolve, Body};
pub use usage::Usage;

#[derive(Debug, Clone, Copy, PartialEq, Serialize)]
#[serde(rename_all = "kebab-case")]
pub enum FinishReason {
    Stop,
    Length,
    ToolCalls,
    ContentFilter,
    Error,
    Unknown,
}

#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct ToolResult {
    #[serde(rename = "type")]
    pub kind: &'static str,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub value: Option<Value>,
}

#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(
    tag = "type",
    rename_all = "kebab-case",
    rename_all_fields = "camelCase"
)]
pub enum Event {
    StepStart {
        index: u32,
    },
    TextStart {
        id: String,
        #[serde(skip_serializing_if = "Option::is_none")]
        provider_metadata: Option<Value>,
    },
    TextDelta {
        id: String,
        text: String,
        #[serde(skip_serializing_if = "Option::is_none")]
        provider_metadata: Option<Value>,
    },
    TextEnd {
        id: String,
        #[serde(skip_serializing_if = "Option::is_none")]
        provider_metadata: Option<Value>,
    },
    ReasoningStart {
        id: String,
        #[serde(skip_serializing_if = "Option::is_none")]
        provider_metadata: Option<Value>,
    },
    ReasoningDelta {
        id: String,
        text: String,
        #[serde(skip_serializing_if = "Option::is_none")]
        provider_metadata: Option<Value>,
    },
    ReasoningEnd {
        id: String,
        #[serde(skip_serializing_if = "Option::is_none")]
        provider_metadata: Option<Value>,
    },
    ToolInputStart {
        id: String,
        name: String,
        #[serde(skip_serializing_if = "Option::is_none")]
        provider_metadata: Option<Value>,
    },
    ToolInputDelta {
        id: String,
        name: String,
        text: String,
    },
    ToolInputEnd {
        id: String,
        name: String,
        #[serde(skip_serializing_if = "Option::is_none")]
        provider_metadata: Option<Value>,
    },
    ToolCall {
        id: String,
        name: String,
        input: Value,
        #[serde(skip_serializing_if = "Option::is_none")]
        provider_executed: Option<bool>,
        #[serde(skip_serializing_if = "Option::is_none")]
        provider_metadata: Option<Value>,
    },
    ToolResult {
        id: String,
        name: String,
        result: ToolResult,
        provider_executed: bool,
        #[serde(skip_serializing_if = "Value::is_null")]
        provider_metadata: Value,
    },
    ToolError {
        id: String,
        name: String,
        message: String,
    },
    StepFinish {
        index: u32,
        reason: FinishReason,
        #[serde(skip_serializing_if = "Option::is_none")]
        usage: Option<Usage>,
        #[serde(skip_serializing_if = "Option::is_none")]
        provider_metadata: Option<Value>,
    },
    Finish {
        reason: FinishReason,
        #[serde(skip_serializing_if = "Option::is_none")]
        usage: Option<Usage>,
        #[serde(skip_serializing_if = "Option::is_none")]
        provider_metadata: Option<Value>,
    },
    ProviderError {
        message: String,
        #[serde(skip_serializing_if = "Option::is_none")]
        classification: Option<&'static str>,
        #[serde(skip_serializing_if = "Option::is_none")]
        retryable: Option<bool>,
    },
}

#[derive(Debug, Clone, PartialEq)]
pub enum Fault {
    Event,
    Output {
        message: String,
        raw: Option<String>,
    },
}

#[derive(Debug, Clone, Copy, PartialEq)]
pub enum Protocol {
    AnthropicMessages,
    BedrockConverse,
    Gemini,
    OpenAiChat,
    OpenAiResponses,
    OpenRouterChat,
}

impl Protocol {
    pub fn from_id(id: &str) -> Option<Protocol> {
        Some(match id {
            "anthropic-messages" => Protocol::AnthropicMessages,
            "bedrock-converse" => Protocol::BedrockConverse,
            "gemini" => Protocol::Gemini,
            "openai-chat" => Protocol::OpenAiChat,
            "openai-responses" => Protocol::OpenAiResponses,
            "openrouter-chat" => Protocol::OpenRouterChat,
            _ => return None,
        })
    }

    pub fn framing(self) -> Framing {
        match self {
            Protocol::BedrockConverse => Framing::AwsEventStream(AwsEventStream::default()),
            _ => Framing::Sse(Sse::default()),
        }
    }
}

enum State {
    Anthropic(anthropic::State),
    Bedrock(bedrock::State),
    Gemini(gemini::State),
    Chat(openai_chat::State),
    Responses(openai_responses::State),
}

pub struct Decoder {
    state: State,
    done: bool,
}

impl Decoder {
    pub fn new(protocol: Protocol, store: Option<bool>) -> Decoder {
        let state = match protocol {
            Protocol::AnthropicMessages => State::Anthropic(Default::default()),
            Protocol::BedrockConverse => State::Bedrock(Default::default()),
            Protocol::Gemini => State::Gemini(Default::default()),
            Protocol::OpenAiChat | Protocol::OpenRouterChat => State::Chat(Default::default()),
            Protocol::OpenAiResponses => State::Responses(openai_responses::State::new(store)),
        };
        Decoder { state, done: false }
    }

    pub fn done(&self) -> bool {
        self.done
    }

    pub fn frame(&mut self, frame: &str) -> Result<Vec<Event>, Fault> {
        let mut events = Vec::new();
        if self.done {
            return Ok(events);
        }
        let shape = match &self.state {
            State::Anthropic(_) => &anthropic::EVENT,
            State::Bedrock(_) => &bedrock::EVENT,
            State::Gemini(_) => &gemini::EVENT,
            State::Chat(_) => &openai_chat::EVENT,
            State::Responses(_) => &openai_responses::EVENT,
        };
        let event = parse(frame)
            .and_then(|value| conform(value, shape))
            .ok_or(Fault::Event)?;
        match &mut self.state {
            State::Anthropic(state) => state.step(&event, &mut events)?,
            State::Bedrock(state) => state.step(&event, &mut events)?,
            State::Gemini(state) => state.step(&event, &mut events),
            State::Chat(state) => state.step(&event, &mut events)?,
            State::Responses(state) => {
                self.done = openai_responses::terminal(&event);
                state.step(&event, &mut events)?
            }
        }
        Ok(events)
    }

    pub fn halt(self) -> Vec<Event> {
        match self.state {
            State::Bedrock(state) => state.halt(),
            State::Gemini(state) => state.halt(),
            State::Chat(state) => state.halt(),
            State::Anthropic(_) | State::Responses(_) => Vec::new(),
        }
    }
}

pub fn parse(source: &str) -> Option<Value> {
    serde_json::from_str(source)
        .or_else(|error| match replace_lone_surrogates(source) {
            Cow::Owned(source) => serde_json::from_str(&source),
            Cow::Borrowed(_) => Err(error),
        })
        .ok()
}

fn replace_lone_surrogates(source: &str) -> Cow<'_, str> {
    let bytes = source.as_bytes();
    let unit = |at: usize| {
        let escape = bytes.get(at..at + 6)?;
        let digits = escape.strip_prefix(b"\\u")?;
        let valid = digits.iter().all(u8::is_ascii_hexdigit);
        valid.then(|| u16::from_str_radix(std::str::from_utf8(digits).ok()?, 16).ok())?
    };
    let mut out = String::new();
    let mut copied = 0;
    let mut at = 0;
    while let Some(found) = memchr::memchr(b'\\', &bytes[at..]) {
        at += found;
        match unit(at) {
            Some(0xd800..=0xdbff) if matches!(unit(at + 6), Some(0xdc00..=0xdfff)) => at += 12,
            Some(0xd800..=0xdfff) => {
                out.push_str(&source[copied..at]);
                out.push_str("\\ufffd");
                at += 6;
                copied = at;
            }
            _ => at = (at + 2).min(bytes.len()),
        }
    }
    if copied == 0 {
        return Cow::Borrowed(source);
    }
    out.push_str(&source[copied..]);
    Cow::Owned(out)
}

fn metadata(provider: &str, fields: Value) -> Value {
    json!({ provider: fields })
}

fn object<const N: usize>(fields: [(&str, Option<&Value>); N]) -> Value {
    let present = fields
        .into_iter()
        .filter_map(|(name, value)| Some((name.to_owned(), value?.clone())));
    Value::Object(present.collect::<Map<_, _>>())
}

fn text<'a>(value: &'a Value, name: &str) -> Option<&'a str> {
    value.get(name)?.as_str()
}

fn filled<'a>(value: &'a Value, name: &str) -> Option<&'a str> {
    text(value, name).filter(|text| !text.is_empty())
}

fn provider_error(message: String, overflow: bool) -> Event {
    Event::ProviderError {
        message,
        classification: overflow.then_some("context-overflow"),
        retryable: None,
    }
}

const TEXT: Shape = Shape::Text;
const NUMBER: Shape = Shape::Number;
static TEXT_REF: Shape = Shape::Text;
static NUMBER_REF: Shape = Shape::Number;
const TEXT_OR_NULL: Shape = Shape::Nullable(&TEXT_REF);
const NUMBER_OR_NULL: Shape = Shape::Nullable(&NUMBER_REF);

#[cfg(test)]
mod http_tests;
#[cfg(test)]
mod tests;
