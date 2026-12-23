use serde_json::{json, Value};

use super::super::calls::{Calls, Delta};
use super::super::prompt::is_url;
use super::super::{unsupported, valid, Ask, Broken, Draft, Format, Fresh, Made, Step};
use super::{
    arguments, parts, refused, settings, system_role, traits, ANY, BOOL, CACHE_MODE, ERROR,
    LOGPROBS, NUMBER, NUMBER_OR_NULL, NUMBER_REF, RETENTION, SYSTEM_MODE, TEXT, TEXT_OR_NULL,
    TEXT_REF, TIERS, VERBOSITY,
};
use crate::json::stringify;
use crate::llm::{FinishReason, Usage};
use crate::sessions::{accept, maybe, need, Shape};

static SETTINGS: Shape = Shape::Object(&[
    maybe("logitBias", Shape::Map(&NUMBER_REF)),
    maybe("logprobs", Shape::First(&[Shape::Bool, Shape::Number])),
    maybe("parallelToolCalls", BOOL),
    maybe("user", TEXT),
    maybe(
        "reasoningEffort",
        Shape::One(&["none", "minimal", "low", "medium", "high", "xhigh", "max"]),
    ),
    maybe("maxCompletionTokens", NUMBER),
    maybe("store", BOOL),
    maybe("metadata", Shape::Map(&TEXT_REF)),
    maybe("prediction", Shape::Map(&ANY)),
    maybe("serviceTier", TIERS),
    maybe("strictJsonSchema", BOOL),
    maybe("textVerbosity", VERBOSITY),
    maybe("promptCacheKey", TEXT),
    maybe(
        "promptCacheOptions",
        Shape::Object(&[
            maybe("mode", CACHE_MODE),
            maybe("ttl", Shape::One(&["30m"])),
        ]),
    ),
    maybe("promptCacheRetention", RETENTION),
    maybe("safetyIdentifier", TEXT),
    maybe("systemMessageMode", SYSTEM_MODE),
    maybe("forceReasoning", BOOL),
]);

fn media(part: &Value, index: usize) -> Result<Value, String> {
    let media = part["mediaType"].as_str().unwrap_or_default();
    let data = part["data"].as_str().unwrap_or_default();
    let url = is_url(data);
    if media.starts_with("image/") {
        let media = match media {
            "image/*" => "image/jpeg",
            media => media,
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
            _ => {
                let what = format!("audio content parts with media type {media}");
                return Err(unsupported(&what));
            }
        };
        let audio = json!({ "data": data, "format": format });
        return Ok(json!({ "type": "input_audio", "input_audio": audio }));
    }
    if media != "application/pdf" {
        return Err(unsupported(&format!("file part media type {media}")));
    }
    if url {
        return Err(unsupported("PDF file parts with URLs"));
    }
    if data.starts_with("file-") {
        return Ok(json!({ "type": "file", "file": { "file_id": data } }));
    }
    let name = part["filename"].as_str().map(str::to_owned);
    let name = name.unwrap_or_else(|| format!("part-{index}.pdf"));
    let data = format!("data:application/pdf;base64,{data}");
    Ok(json!({ "type": "file", "file": { "filename": name, "file_data": data } }))
}

fn user(message: &Value) -> Result<Value, String> {
    if let Some([only]) = message["content"].as_array().map(Vec::as_slice) {
        if only["type"] == "text" {
            return Ok(json!({ "role": "user", "content": only["text"] }));
        }
    }
    let content = parts(message)
        .enumerate()
        .map(|(index, part)| match part["type"] == "text" {
            true => Ok(json!({ "type": "text", "text": part["text"] })),
            false => media(part, index),
        });
    Ok(json!({ "role": "user", "content": content.collect::<Result<Value, _>>()? }))
}

fn assistant(message: &Value) -> Value {
    let (mut text, mut calls) = (String::new(), Vec::new());
    for part in parts(message) {
        match part["type"].as_str() {
            Some("text") => text.push_str(part["text"].as_str().unwrap_or_default()),
            Some("tool-call") => calls.push(json!({
                "id": part["toolCallId"],
                "type": "function",
                "function": { "name": part["toolName"], "arguments": arguments(&part["input"]) },
            })),
            _ => {}
        }
    }
    let nothing = text.is_empty() && !calls.is_empty();
    let content = if nothing { Value::Null } else { text.into() };
    let mut out = json!({ "role": "assistant", "content": content });
    if !calls.is_empty() {
        out["tool_calls"] = calls.into();
    }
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
    json!({ "role": "tool", "tool_call_id": part["toolCallId"], "content": content })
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

pub fn request(ask: &Ask) -> Result<Made, String> {
    let id = ask.model.api.id.as_str();
    let settings = settings(ask.options, "openai", &SETTINGS)?.unwrap_or_else(|| json!({}));
    let traits = traits(id);
    let reasons = settings["forceReasoning"].as_bool();
    let reasons = reasons.unwrap_or(traits.reasons);
    let sampled = !reasons || traits.samples(&settings);
    let given = |name: &str| settings.get(name).cloned();
    let number = |value: Option<f64>| value.map(Value::from);

    let role = system_role(&settings, reasons || traits.reasons);
    let mut messages = Vec::with_capacity(ask.prompt.len());
    for message in ask.prompt {
        match message["role"].as_str() {
            Some("system") => {
                let system =
                    role.map(|role| json!({ "role": role, "content": message["content"] }));
                messages.extend(system);
            }
            Some("user") => messages.push(user(message)?),
            Some("assistant") => messages.push(assistant(message)),
            _ => {
                let results = parts(message).filter(|part| part["type"] == "tool-result");
                messages.extend(results.map(result));
            }
        }
    }

    let logprobs = &settings["logprobs"];
    let wants_logprobs = *logprobs == true || logprobs.is_number();
    let top_logprobs = match logprobs {
        Value::Bool(wanted) => wanted.then(|| 0.into()),
        Value::Number(_) => Some(logprobs.clone()),
        _ => None,
    };
    let search =
        id.starts_with("gpt-4o-search-preview") || id.starts_with("gpt-4o-mini-search-preview");
    let mut draft = Draft::default();
    draft.set("model", Some(id.into()));
    draft.set("logit_bias", given("logitBias").filter(|_| !reasons));
    let shown = wants_logprobs && sampled;
    draft.set("logprobs", shown.then(|| true.into()));
    draft.set("top_logprobs", top_logprobs.filter(|_| !reasons));
    draft.set("user", given("user"));
    draft.set("parallel_tool_calls", given("parallelToolCalls"));
    draft.set(
        "max_tokens",
        number(ask.max_output_tokens.filter(|_| !reasons)),
    );
    let warm = sampled && (reasons || !search);
    draft.set("temperature", number(ask.temperature.filter(|_| warm)));
    draft.set("top_p", number(ask.top_p.filter(|_| sampled)));
    draft.set("verbosity", given("textVerbosity"));
    let most = number(ask.max_output_tokens.filter(|_| reasons));
    draft.set(
        "max_completion_tokens",
        given("maxCompletionTokens").or(most),
    );
    draft.set("store", given("store"));
    draft.set("metadata", given("metadata"));
    draft.set("prediction", given("prediction"));
    draft.set("reasoning_effort", traits.effort(&settings).cloned());
    draft.set("service_tier", traits.tier(&settings));
    draft.set("prompt_cache_key", given("promptCacheKey"));
    draft.set("prompt_cache_options", given("promptCacheOptions"));
    let retention = given("promptCacheRetention").filter(|_| !traits.newest);
    draft.set("prompt_cache_retention", retention);
    draft.set("safety_identifier", given("safetyIdentifier"));
    draft.set("messages", Some(messages.into()));
    if !ask.tools.is_empty() {
        draft.set("tools", Some(ask.tools.iter().map(tool).collect()));
        draft.set(
            "tool_choice",
            Some(ask.tool_choice.unwrap_or("auto").into()),
        );
    }
    draft.set("stream", Some(true.into()));
    draft.set("stream_options", Some(json!({ "include_usage": true })));
    Ok(Made {
        body: stringify(&draft.done()),
        headers: Vec::new(),
    })
}

static CALLS: Shape = Shape::List(&Shape::Object(&[
    need("index", NUMBER),
    maybe("id", TEXT_OR_NULL),
    maybe("type", Shape::Nullable(&Shape::One(&["function"]))),
    need(
        "function",
        Shape::Object(&[
            maybe("name", TEXT_OR_NULL),
            maybe("arguments", TEXT_OR_NULL),
        ]),
    ),
]));
static ANNOTATIONS: Shape = Shape::List(&Shape::Object(&[
    need("type", Shape::One(&["url_citation"])),
    need(
        "url_citation",
        Shape::Object(&[
            need("start_index", NUMBER),
            need("end_index", NUMBER),
            need("url", TEXT),
            need("title", TEXT),
        ]),
    ),
]));
static DELTA: Shape = Shape::Object(&[
    maybe("role", Shape::Nullable(&Shape::One(&["assistant"]))),
    maybe("content", TEXT_OR_NULL),
    maybe("refusal", TEXT_OR_NULL),
    maybe("tool_calls", Shape::Nullable(&CALLS)),
    maybe("annotations", Shape::Nullable(&ANNOTATIONS)),
]);
static SAID: Shape = Shape::Object(&[
    maybe("content", Shape::Nullable(&LOGPROBS)),
    maybe("refusal", Shape::Nullable(&LOGPROBS)),
]);
static CHOICE: Shape = Shape::Object(&[
    maybe("delta", Shape::Nullable(&DELTA)),
    maybe("logprobs", Shape::Nullable(&SAID)),
    maybe("finish_reason", TEXT_OR_NULL),
    need("index", NUMBER),
]);
static CACHED: Shape = Shape::Object(&[
    maybe("cached_tokens", NUMBER_OR_NULL),
    maybe("cache_write_tokens", NUMBER_OR_NULL),
]);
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
]);

const TEXT_ID: &str = "0";

pub struct Stream {
    calls: Calls,
    opened: bool,
    text: bool,
    refused: bool,
    reason: Option<String>,
    usage: Value,
    metadata: Value,
    logprobs: Option<Vec<Value>>,
}

fn shows(choice: &Value) -> bool {
    let delta = &choice["delta"];
    let said = |name: &str| delta[name].as_str().is_some_and(|text| !text.is_empty());
    let holds = |name: &str| delta[name].as_array().is_some_and(|list| !list.is_empty());
    said("content") || said("refusal") || holds("tool_calls") || holds("annotations")
}

impl Stream {
    pub fn new(fresh: Fresh) -> Stream {
        Stream {
            calls: Calls::new(fresh),
            opened: false,
            text: false,
            refused: false,
            reason: None,
            usage: Value::Null,
            metadata: json!({}),
            logprobs: None,
        }
    }

    fn say(&mut self, text: &str, step: &mut Step) -> Result<(), Broken> {
        if !std::mem::replace(&mut self.text, true) {
            step.text_start(TEXT_ID, None);
        }
        step.text(TEXT_ID, text, None)
    }

    fn delta(&mut self, delta: &Value, step: &mut Step) -> Result<(), Broken> {
        let content = delta["content"].as_str();
        let refusal = delta["refusal"].as_str().filter(|text| !text.is_empty());
        if let Some(text) = content.filter(|text| !text.is_empty() || refusal.is_none()) {
            self.say(text, step)?;
        }
        if let Some(text) = refusal {
            self.refused = true;
            self.say(text, step)?;
        }
        for call in delta["tool_calls"].as_array().into_iter().flatten() {
            let function = &call["function"];
            let delta = Delta {
                index: call["index"].as_f64(),
                id: call["id"].as_str(),
                name: function["name"].as_str(),
                arguments: function["arguments"].as_str(),
                metadata: None,
            };
            self.calls.delta(delta, step)?;
        }
        Ok(())
    }
}

impl Format for Stream {
    fn frame(&mut self, value: Value, step: &mut Step) -> Result<(), Broken> {
        let Some(chunk) = accept(value.clone(), &CHUNK) else {
            let error = valid(&value, &ERROR)?["error"].take();
            return Err(match self.opened {
                true => Broken::Event(error),
                false => refused(&error),
            });
        };
        let choices = chunk["choices"].as_array();
        self.opened |= choices.is_some_and(|choices| choices.iter().any(shows));
        step.start();
        let usage = &chunk["usage"];
        if !usage.is_null() {
            self.usage = usage.clone();
            for (name, from) in [
                ("acceptedPredictionTokens", "accepted_prediction_tokens"),
                ("rejectedPredictionTokens", "rejected_prediction_tokens"),
            ] {
                let count = &usage["completion_tokens_details"][from];
                if !count.is_null() {
                    self.metadata[name] = count.clone();
                }
            }
        }
        let choice = &chunk["choices"][0];
        if let Some(reason) = choice["finish_reason"].as_str() {
            self.reason = Some(reason.to_owned());
        }
        for name in ["content", "refusal"] {
            if let Some(found) = choice["logprobs"][name].as_array() {
                let kept = self.logprobs.get_or_insert_default();
                kept.extend(found.iter().cloned());
            }
        }
        self.delta(&choice["delta"], step)
    }

    fn end(&mut self, step: &mut Step) -> Result<(), Broken> {
        if self.text {
            step.text_end(TEXT_ID, None)?;
        }
        self.calls.end(step);
        let reason = match self.reason.as_deref() {
            Some("stop") if self.refused => FinishReason::ContentFilter,
            Some("stop") => FinishReason::Stop,
            Some("length") => FinishReason::Length,
            Some("content_filter") => FinishReason::ContentFilter,
            Some("function_call" | "tool_calls") => FinishReason::ToolCalls,
            _ => FinishReason::Unknown,
        };
        if let Some(logprobs) = self.logprobs.take() {
            self.metadata["logprobs"] = logprobs.into();
        }
        let metadata = json!({ "openai": self.metadata.take() });
        let count = |value: &Value| value.as_f64().unwrap_or(0.0);
        let raw = &self.usage;
        let cached = &raw["prompt_tokens_details"];
        let (input, output) = (
            count(&raw["prompt_tokens"]),
            count(&raw["completion_tokens"]),
        );
        let usage = match raw.is_null() {
            true => Usage::default(),
            false => Usage {
                input_tokens: Some(input),
                output_tokens: Some(output),
                total_tokens: Some(input + output),
                cache_read_input_tokens: Some(count(&cached["cached_tokens"])),
                cache_write_input_tokens: cached["cache_write_tokens"].as_f64(),
                reasoning_tokens: Some(count(
                    &raw["completion_tokens_details"]["reasoning_tokens"],
                )),
                ..Usage::default()
            },
        };
        step.finish(reason, self.reason.as_deref(), usage, metadata);
        Ok(())
    }
}
