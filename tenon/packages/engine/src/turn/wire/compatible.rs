use serde_json::{json, Value};

use super::calls::{Calls, Delta};
use super::prompt::is_url;
use super::{read, spread, unsupported, valid, Ask, Broken, Draft, Format, Fresh, Made, Step};
use crate::json::{js_trim, stringify};
use crate::llm::{FinishReason, Usage};
use crate::planner::image::base64_text;
use crate::sessions::{accept, maybe, need, Shape};
use crate::turn::{Fields, Model};

#[derive(Debug, Clone, Copy, PartialEq)]
pub enum Service {
    Any,
    Cerebras,
    DeepInfra,
    TogetherAi,
    Vercel,
}

impl Service {
    pub fn from_npm(npm: &str) -> Option<Service> {
        Some(match npm {
            "@ai-sdk/openai-compatible" => Service::Any,
            "@ai-sdk/cerebras" => Service::Cerebras,
            "@ai-sdk/deepinfra" => Service::DeepInfra,
            "@ai-sdk/togetherai" => Service::TogetherAi,
            "@ai-sdk/vercel" => Service::Vercel,
            _ => return None,
        })
    }

    pub fn base_url(self) -> Option<&'static str> {
        Some(match self {
            Service::Any => return None,
            Service::Cerebras => "https://api.cerebras.ai/v1",
            Service::DeepInfra => "https://api.deepinfra.com/v1",
            Service::TogetherAi => "https://api.together.xyz/v1",
            Service::Vercel => "https://api.v0.dev/v1",
        })
    }

    pub fn path(self) -> &'static str {
        match self {
            Service::DeepInfra => "/openai/chat/completions",
            _ => "/chat/completions",
        }
    }

    fn name(self, model: &Model) -> &str {
        match self {
            Service::Any => js_trim(model.provider_id.split('.').next().unwrap_or_default()),
            Service::Cerebras => "cerebras",
            Service::DeepInfra => "deepinfra",
            Service::TogetherAi => "togetherai",
            Service::Vercel => "vercel",
        }
    }
}

fn camel(name: &str) -> String {
    let mut out = String::with_capacity(name.len());
    let mut characters = name.chars().peekable();
    while let Some(character) = characters.next() {
        let next = characters.peek().filter(|next| next.is_ascii_lowercase());
        match next {
            Some(next) if matches!(character, '_' | '-') => {
                out.push(next.to_ascii_uppercase());
                characters.next();
            }
            _ => out.push(character),
        }
    }
    out
}

fn media(part: &Value) -> Result<Value, String> {
    let media = part["mediaType"].as_str().unwrap_or_default();
    let data = part["data"].as_str().unwrap_or_default();
    let url = is_url(data);
    if media.starts_with("image/") {
        let media = if media == "image/*" {
            "image/jpeg"
        } else {
            media
        };
        let url = match url {
            true => data.to_owned(),
            false => format!("data:{media};base64,{data}"),
        };
        return Ok(json!({ "type": "image_url", "image_url": { "url": url } }));
    }
    if media.starts_with("audio/") {
        let format = match media {
            _ if url => return Err(unsupported("audio file parts with URLs")),
            "audio/wav" => "wav",
            "audio/mp3" | "audio/mpeg" => "mp3",
            _ => return Err(unsupported(&format!("audio media type {media}"))),
        };
        let audio = json!({ "data": data, "format": format });
        return Ok(json!({ "type": "input_audio", "input_audio": audio }));
    }
    if media == "application/pdf" {
        if url {
            return Err(unsupported("PDF file parts with URLs"));
        }
        let name = part["filename"].as_str().unwrap_or("document.pdf");
        let data = format!("data:application/pdf;base64,{data}");
        let file = json!({ "filename": name, "file_data": data });
        return Ok(json!({ "type": "file", "file": file }));
    }
    if media.starts_with("text/") {
        let text = match url {
            true => data.to_owned(),
            false => base64_text(data).ok_or("The string contains invalid characters.")?,
        };
        return Ok(json!({ "type": "text", "text": text }));
    }
    Err(unsupported(&format!("file part media type {media}")))
}

fn own(value: &Value) -> &Value {
    &value["providerOptions"]["openaiCompatible"]
}

fn parts(message: &Value) -> impl Iterator<Item = &Value> {
    message["content"].as_array().into_iter().flatten()
}

fn user(message: &Value) -> Result<Value, String> {
    let mut content = Vec::new();
    if let Some([only]) = message["content"].as_array().map(Vec::as_slice) {
        if only["type"] == "text" {
            let mut out = json!({ "role": "user", "content": only["text"] });
            spread(&mut out, own(only));
            return Ok(out);
        }
    }
    for part in parts(message) {
        let mut converted = match part["type"] == "text" {
            true => json!({ "type": "text", "text": part["text"] }),
            false => media(part)?,
        };
        spread(&mut converted, own(part));
        content.push(converted);
    }
    let mut out = json!({ "role": "user", "content": content });
    spread(&mut out, own(message));
    Ok(out)
}

fn arguments(input: &Value) -> String {
    match input.as_str() {
        Some(text) if read(text).is_ok() => text.to_owned(),
        _ => stringify(input),
    }
}

fn assistant(message: &Value) -> Value {
    let (mut text, mut reasoning, mut calls) = (String::new(), String::new(), Vec::new());
    for part in parts(message) {
        let said = part["text"].as_str().unwrap_or_default();
        match part["type"].as_str() {
            Some("text") => text.push_str(said),
            Some("reasoning") => reasoning.push_str(said),
            Some("tool-call") => {
                let function =
                    json!({ "name": part["toolName"], "arguments": arguments(&part["input"]) });
                let mut call =
                    json!({ "id": part["toolCallId"], "type": "function", "function": function });
                spread(&mut call, own(part));
                let signature = part["providerOptions"]["google"]["thoughtSignature"].as_str();
                if let Some(signature) = signature.filter(|signature| !signature.is_empty()) {
                    call["extra_content"] = json!({ "google": { "thought_signature": signature } });
                }
                calls.push(call);
            }
            _ => {}
        }
    }
    let nothing = text.is_empty() && !calls.is_empty();
    let content = if nothing { Value::Null } else { text.into() };
    let mut out = json!({ "role": "assistant", "content": content });
    if !reasoning.is_empty() {
        out["reasoning_content"] = reasoning.into();
    }
    if !calls.is_empty() {
        out["tool_calls"] = calls.into();
    }
    spread(&mut out, own(message));
    out
}

fn result(part: &Value) -> Value {
    let output = &part["output"];
    let content = match output["type"].as_str() {
        Some("text" | "error-text") => output["value"].clone(),
        Some("execution-denied") => {
            let reason = output["reason"].as_str();
            reason.unwrap_or("Tool call execution denied.").into()
        }
        _ => stringify(&output["value"]).into(),
    };
    let mut out = json!({ "role": "tool", "tool_call_id": part["toolCallId"], "content": content });
    spread(&mut out, own(part));
    out
}

fn messages(service: Service, prompt: &[Value]) -> Result<Vec<Value>, String> {
    let mut out = Vec::with_capacity(prompt.len());
    for message in prompt {
        match message["role"].as_str() {
            Some("system") => {
                let mut system = json!({ "role": "system", "content": message["content"] });
                spread(&mut system, own(message));
                out.push(system);
            }
            Some("user") => out.push(user(message)?),
            Some("assistant") => {
                let mut said = assistant(message);
                if let Some(fields) = said
                    .as_object_mut()
                    .filter(|_| service == Service::Cerebras)
                {
                    let reasoning = fields.shift_remove("reasoning_content");
                    if let Some(reasoning) = reasoning.filter(|_| !fields.contains_key("reasoning"))
                    {
                        fields.insert("reasoning".to_owned(), reasoning);
                    }
                }
                out.push(said);
            }
            _ => {
                let results = parts(message).filter(|part| part["type"] == "tool-result");
                out.extend(results.map(result));
            }
        }
    }
    Ok(out)
}

const TEXT: Shape = Shape::Text;
static TEXT_REF: Shape = Shape::Text;
static NUMBER_REF: Shape = Shape::Number;
const TEXT_OR_NULL: Shape = Shape::Nullable(&TEXT_REF);
const NUMBER_OR_NULL: Shape = Shape::Nullable(&NUMBER_REF);

static SETTINGS: Shape = Shape::Object(&[
    maybe("user", TEXT),
    maybe("reasoningEffort", TEXT_OR_NULL),
    maybe("textVerbosity", TEXT),
    maybe("strictJsonSchema", Shape::Bool),
]);

fn settings(options: &Fields, name: &str) -> Result<Value, String> {
    let camel = camel(name);
    let mut out = json!({});
    for key in ["openai-compatible", "openaiCompatible", name, &camel] {
        let given = options.get(key).filter(|value| !value.is_null());
        if let Some(given) = given {
            let valid = accept(given.clone(), &SETTINGS);
            let valid = valid.ok_or_else(|| format!("invalid {key} provider options"))?;
            spread(&mut out, &valid);
        }
    }
    Ok(out)
}

fn tool(tool: &Value) -> Value {
    let mut function = json!({ "name": tool["name"] });
    for (name, from) in [
        ("description", "description"),
        ("parameters", "inputSchema"),
        ("strict", "strict"),
    ] {
        if let Some(value) = tool.get(from) {
            function[name] = value.clone();
        }
    }
    json!({ "type": "function", "function": function })
}

pub fn request(service: Service, ask: &Ask) -> Result<Made, String> {
    let name = service.name(ask.model);
    let settings = settings(ask.options, name)?;
    let number = |value: Option<f64>| value.map(Value::from);
    let mut draft = Draft::default();
    draft.set("model", Some(ask.model.api.id.as_str().into()));
    draft.set("user", settings.get("user").cloned());
    draft.set("max_tokens", number(ask.max_output_tokens));
    draft.set("temperature", number(ask.temperature));
    draft.set("top_p", number(ask.top_p));
    for name in [
        "frequency_penalty",
        "presence_penalty",
        "response_format",
        "stop",
        "seed",
    ] {
        draft.set(name, None);
    }
    let Shape::Object(known) = &SETTINGS else {
        unreachable!()
    };
    for key in [name, &camel(name)] {
        let given = ask.options.get(key).and_then(Value::as_object);
        for (name, value) in given.into_iter().flatten() {
            if !known.iter().any(|field| field.name() == name) {
                draft.set(name, Some(value.clone()));
            }
        }
    }
    if let Some(effort) = settings.get("reasoningEffort") {
        draft.set("reasoning_effort", Some(effort.clone()));
    }
    draft.set("verbosity", settings.get("textVerbosity").cloned());
    draft.set("messages", Some(messages(service, ask.prompt)?.into()));
    let tools = Some(ask.tools).filter(|tools| !tools.is_empty());
    draft.set("tools", tools.map(|tools| tools.iter().map(tool).collect()));
    let choice = tools.map(|_| ask.tool_choice.unwrap_or("auto").into());
    draft.set("tool_choice", choice);
    draft.set("stream", Some(true.into()));
    let counted = match service {
        Service::Any => ask.include_usage,
        Service::TogetherAi => true,
        _ => false,
    };
    let counted = counted.then(|| json!({ "include_usage": true }));
    draft.set("stream_options", counted);
    Ok(Made {
        body: stringify(&draft.done()),
        headers: Vec::new(),
    })
}

const CALL: Shape = Shape::Object(&[
    maybe("index", NUMBER_OR_NULL),
    maybe("id", TEXT_OR_NULL),
    need(
        "function",
        Shape::Object(&[
            maybe("name", TEXT_OR_NULL),
            maybe("arguments", TEXT_OR_NULL),
        ]),
    ),
    maybe("extra_content", Shape::Nullable(&EXTRA)),
]);
static EXTRA: Shape = Shape::Object(&[maybe("google", Shape::Nullable(&SIGNATURE))]);
static SIGNATURE: Shape = Shape::Object(&[maybe("thought_signature", TEXT_OR_NULL)]);
static CALL_REF: Shape = CALL;
static CALLS: Shape = Shape::List(&CALL_REF);
static PIECE: Shape = Shape::Object(&[
    need("type", TEXT),
    maybe("text", Shape::Any),
    maybe("thinking", Shape::Any),
]);
static CONTENT: Shape = Shape::First(&[Shape::Text, Shape::List(&PIECE)]);
static ROLE: Shape = Shape::One(&["assistant", ""]);
static DELTA: Shape = Shape::Object(&[
    maybe("role", Shape::Nullable(&ROLE)),
    maybe("content", Shape::Nullable(&CONTENT)),
    maybe("refusal", Shape::Any),
    maybe("reasoning_content", TEXT_OR_NULL),
    maybe("reasoning", TEXT_OR_NULL),
    maybe("tool_calls", Shape::Nullable(&CALLS)),
]);
static CHOICE: Shape = Shape::Object(&[
    maybe("delta", Shape::Nullable(&DELTA)),
    maybe("finish_reason", TEXT_OR_NULL),
]);
static CACHED: Shape = Shape::Object(&[maybe("cached_tokens", NUMBER_OR_NULL)]);
static SPENT: Shape = Shape::Object(&[
    maybe("reasoning_tokens", NUMBER_OR_NULL),
    maybe("accepted_prediction_tokens", NUMBER_OR_NULL),
    maybe("rejected_prediction_tokens", NUMBER_OR_NULL),
]);
static USAGE: Shape = Shape::Object(&[
    maybe("prompt_tokens", NUMBER_OR_NULL),
    maybe("completion_tokens", NUMBER_OR_NULL),
    maybe("total_tokens", NUMBER_OR_NULL),
    maybe("prompt_tokens_details", Shape::Nullable(&CACHED)),
    maybe("completion_tokens_details", Shape::Nullable(&SPENT)),
]);
static CHUNK: Shape = Shape::Object(&[
    maybe("id", TEXT_OR_NULL),
    maybe("created", NUMBER_OR_NULL),
    maybe("model", TEXT_OR_NULL),
    need("choices", Shape::List(&CHOICE)),
    maybe("usage", Shape::Nullable(&USAGE)),
    maybe("error", Shape::Any),
]);
static CODE: Shape = Shape::First(&[Shape::Text, Shape::Number]);
static ERROR: Shape = Shape::Object(&[need(
    "error",
    Shape::Object(&[
        need("message", TEXT),
        maybe("type", TEXT_OR_NULL),
        maybe("param", Shape::Any),
        maybe("code", Shape::Nullable(&CODE)),
    ]),
)]);
static CEREBRAS_ERROR: Shape = Shape::Object(&[
    need("message", TEXT),
    need("type", TEXT),
    need("param", TEXT),
    need("code", TEXT),
]);

struct Pending {
    index: f64,
    id: Option<String>,
    input: String,
    signature: Option<Value>,
}

pub struct Stream {
    service: Service,
    key: String,
    calls: Calls,
    pending: Vec<Pending>,
    forwarded: Vec<f64>,
    reasoning: bool,
    text: bool,
    refused: bool,
    reason: Option<String>,
    usage: Value,
}

const TEXT_ID: &str = "txt-0";
const REASONING_ID: &str = "reasoning-0";

fn count(value: &Value) -> f64 {
    value.as_f64().unwrap_or(0.0)
}

fn usage(service: Service, raw: &Value) -> Usage {
    if raw.is_null() {
        return Usage::default();
    }
    let input = count(&raw["prompt_tokens"]);
    let mut output = count(&raw["completion_tokens"]);
    let reasoning = count(&raw["completion_tokens_details"]["reasoning_tokens"]);
    if service == Service::DeepInfra && reasoning > output {
        output += reasoning;
    }
    Usage {
        input_tokens: Some(input),
        output_tokens: Some(output),
        cache_read_input_tokens: Some(count(&raw["prompt_tokens_details"]["cached_tokens"])),
        reasoning_tokens: Some(reasoning),
        total_tokens: Some(input + output),
        ..Usage::default()
    }
}

fn error_shape(service: Service) -> &'static Shape {
    match service {
        Service::Cerebras => &CEREBRAS_ERROR,
        _ => &ERROR,
    }
}

pub fn refusal(service: Service, body: Value) -> Option<String> {
    let error = accept(body, error_shape(service))?;
    let message = error.get("error").unwrap_or(&error)["message"].as_str();
    message.map(str::to_owned)
}

impl Stream {
    pub fn new(service: Service, ask: &Ask, fresh: Fresh) -> Stream {
        let name = service.name(ask.model);
        let camel = camel(name);
        let given = ask
            .options
            .get(&camel)
            .is_some_and(|value| !value.is_null());
        Stream {
            service,
            key: if given { camel } else { name.to_owned() },
            calls: Calls::new(fresh),
            pending: Vec::new(),
            forwarded: Vec::new(),
            reasoning: false,
            text: false,
            refused: false,
            reason: None,
            usage: Value::Null,
        }
    }

    fn say(&mut self, text: &str, step: &mut Step) -> Result<(), Broken> {
        self.stop_reasoning(step)?;
        if !std::mem::replace(&mut self.text, true) {
            step.text_start(TEXT_ID, None);
        }
        step.text(TEXT_ID, text, None)
    }

    fn think(&mut self, text: &str, step: &mut Step) -> Result<(), Broken> {
        self.stop_text(step)?;
        if !std::mem::replace(&mut self.reasoning, true) {
            step.reasoning_start(REASONING_ID, None);
        }
        step.reasoning(REASONING_ID, text, None)
    }

    fn stop_text(&mut self, step: &mut Step) -> Result<(), Broken> {
        if std::mem::take(&mut self.text) {
            step.text_end(TEXT_ID, None)?;
        }
        Ok(())
    }

    fn stop_reasoning(&mut self, step: &mut Step) -> Result<(), Broken> {
        if std::mem::take(&mut self.reasoning) {
            step.reasoning_end(REASONING_ID, None)?;
        }
        Ok(())
    }

    fn delta(&mut self, delta: &Value, step: &mut Step) -> Result<(), Broken> {
        let reasoning = delta["reasoning_content"]
            .as_str()
            .or(delta["reasoning"].as_str());
        if let Some(text) = reasoning.filter(|text| !text.is_empty()) {
            self.think(text, step)?;
        }
        match &delta["content"] {
            Value::String(text) if !text.is_empty() => self.say(text, step)?,
            Value::Array(pieces) => {
                for piece in pieces {
                    self.piece(piece, step)?;
                }
            }
            _ => {}
        }
        if let Some(refusal) = delta["refusal"].as_str().filter(|text| !text.is_empty()) {
            self.refused = true;
            self.say(refusal, step)?;
        }
        let calls = delta["tool_calls"].as_array();
        if let Some(calls) = calls.filter(|calls| !calls.is_empty()) {
            self.stop_reasoning(step)?;
            for call in calls {
                self.call(call, step)?;
            }
        }
        Ok(())
    }

    fn piece(&mut self, piece: &Value, step: &mut Step) -> Result<(), Broken> {
        let text = piece["text"].as_str();
        if let Some(text) = text.filter(|_| piece["type"] == "text") {
            if !text.is_empty() {
                self.say(text, step)?;
            }
        } else if piece["type"] == "thinking" {
            let chunks = piece["thinking"].as_array().into_iter().flatten();
            let chunks = chunks.filter(|chunk| chunk["type"] == "text");
            let text: String = chunks.filter_map(|chunk| chunk["text"].as_str()).collect();
            if !text.is_empty() {
                self.think(&text, step)?;
            }
        }
        Ok(())
    }

    fn signature(&self, extra: &Value) -> Option<Value> {
        let signature = extra["google"]["thought_signature"].as_str()?;
        let filled = !signature.is_empty();
        filled.then(|| json!({ self.key.as_str(): { "thoughtSignature": signature } }))
    }

    fn call(&mut self, call: &Value, step: &mut Step) -> Result<(), Broken> {
        let (id, function) = (call["id"].as_str(), &call["function"]);
        let (name, arguments) = (function["name"].as_str(), function["arguments"].as_str());
        let index = call["index"].as_f64();
        let waiting = index.filter(|index| !self.forwarded.contains(index));
        let Some(index) = waiting else {
            let delta = Delta {
                index,
                id,
                name,
                arguments,
                metadata: self.signature(&call["extra_content"]),
            };
            return self.calls.delta(delta, step);
        };
        let known = self.pending.iter().position(|call| call.index == index);
        let at = known.unwrap_or_else(|| {
            self.pending.push(Pending {
                index,
                id: None,
                input: String::new(),
                signature: None,
            });
            self.pending.len() - 1
        });
        let pending = &mut self.pending[at];
        if pending.id.is_none() {
            pending.id = id.map(str::to_owned);
        }
        let extra = call.get("extra_content").filter(|extra| !extra.is_null());
        if pending.signature.is_none() {
            pending.signature = extra.cloned();
        }
        pending.input.push_str(arguments.unwrap_or_default());
        if name.is_none() {
            return Ok(());
        }
        let pending = self.pending.remove(at);
        let delta = Delta {
            index: Some(index),
            id: pending.id.as_deref(),
            name,
            arguments: Some(&pending.input),
            metadata: pending.signature.and_then(|extra| self.signature(&extra)),
        };
        self.calls.delta(delta, step)?;
        self.forwarded.push(index);
        Ok(())
    }
}

impl Format for Stream {
    fn frame(&mut self, value: Value, step: &mut Step) -> Result<(), Broken> {
        let Some(chunk) = accept(value.clone(), &CHUNK) else {
            let mut error = valid(&value, error_shape(self.service))?;
            let inner = error.get_mut("error").map(Value::take);
            return Err(Broken::Event(inner.unwrap_or(error)));
        };
        step.start();
        if let Some(error) = chunk.get("error") {
            return Err(Broken::Event(error.clone()));
        }
        if !chunk["usage"].is_null() {
            self.usage = chunk["usage"].clone();
        }
        let choice = &chunk["choices"][0];
        if let Some(reason) = choice["finish_reason"].as_str() {
            self.reason = Some(reason.to_owned());
        }
        self.delta(&choice["delta"], step)
    }

    fn end(&mut self, step: &mut Step) -> Result<(), Broken> {
        self.stop_reasoning(step)?;
        self.stop_text(step)?;
        for pending in std::mem::take(&mut self.pending) {
            let delta = Delta {
                index: Some(pending.index),
                id: pending.id.as_deref(),
                name: None,
                arguments: Some(&pending.input),
                metadata: None,
            };
            self.calls.delta(delta, step)?;
        }
        self.calls.end(step);
        let Some(raw) = self.reason.take() else {
            let message = "Response stream ended without a finish reason.";
            return Err(Broken::Text(message.to_owned()));
        };
        let reason = match raw.as_str() {
            "stop" if self.refused => FinishReason::ContentFilter,
            "stop" => FinishReason::Stop,
            "length" => FinishReason::Length,
            "content_filter" => FinishReason::ContentFilter,
            "function_call" | "tool_calls" => FinishReason::ToolCalls,
            _ => FinishReason::Unknown,
        };
        let mut own = json!({});
        for (name, from) in [
            ("acceptedPredictionTokens", "accepted_prediction_tokens"),
            ("rejectedPredictionTokens", "rejected_prediction_tokens"),
        ] {
            let count = &self.usage["completion_tokens_details"][from];
            if !count.is_null() {
                own[name] = count.clone();
            }
        }
        let metadata = json!({ self.key.as_str(): own });
        let usage = usage(self.service, &self.usage);
        step.finish(reason, Some(&raw), usage, metadata);
        Ok(())
    }
}
