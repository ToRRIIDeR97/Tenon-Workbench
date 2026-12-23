use std::collections::HashMap;

use serde_json::{json, Value};

use super::super::prompt::is_url;
use super::super::{read, unsupported, valid, Ask, Broken, Draft, Format, Made, Step};
use super::{
    arguments, failed, parts, refused, system_role, traits, ANY, BOOL, BOOL_OR_NULL, CACHE_MODE,
    LOGPROBS, NUMBER, NUMBER_OR_NULL, RETENTION, SYSTEM_MODE, TEXT, TEXT_OR_NULL, TEXT_REF, TIERS,
    VERBOSITY,
};
use crate::json::stringify;
use crate::llm::{FinishReason, Usage};
use crate::sessions::{accept, maybe, need, Shape};
use crate::turn::{truthy, Model};

#[derive(Debug, Clone, Copy, PartialEq)]
pub enum Host {
    OpenAi,
    Azure,
    Foundry,
}

impl Host {
    fn key(self, model: &Model) -> &'static str {
        match self {
            Host::OpenAi if !model.provider_id.contains("azure") => "openai",
            _ => "azure",
        }
    }

    fn holds_file(self, data: &str) -> bool {
        data.starts_with(match self {
            Host::OpenAi => "file-",
            _ => "assistant-",
        })
    }
}

const ENCRYPTED: &str = "reasoning.encrypted_content";
const LOGPROBS_SHOWN: &str = "message.output_text.logprobs";

static INCLUDES: Shape = Shape::List(&Shape::One(&[
    ENCRYPTED,
    "file_search_call.results",
    "web_search_call.results",
    LOGPROBS_SHOWN,
]));
static COMPACTIONS: Shape = Shape::List(&Shape::Object(&[
    need("type", Shape::One(&["compaction"])),
    need("compactThreshold", NUMBER),
]));
const EFFORTS: Shape = Shape::One(&["low", "medium", "high", "xhigh", "max"]);
static TIERS_REF: Shape = TIERS;
static VERBOSITY_REF: Shape = VERBOSITY;
static RETENTION_REF: Shape = RETENTION;
static TRUNCATION: Shape = Shape::One(&["auto", "disabled"]);

static SETTINGS: Shape = Shape::Object(&[
    maybe("conversation", TEXT_OR_NULL),
    maybe("include", Shape::Nullable(&INCLUDES)),
    maybe("instructions", TEXT_OR_NULL),
    maybe("logprobs", Shape::First(&[Shape::Bool, Shape::Number])),
    maybe("maxToolCalls", NUMBER_OR_NULL),
    maybe("metadata", Shape::Nullable(&ANY)),
    maybe("parallelToolCalls", BOOL_OR_NULL),
    maybe("previousResponseId", TEXT_OR_NULL),
    maybe("promptCacheKey", TEXT_OR_NULL),
    maybe(
        "promptCacheOptions",
        Shape::Object(&[
            maybe("comparisonResponseId", TEXT),
            maybe("mode", CACHE_MODE),
            maybe("ttl", Shape::One(&["30m", "12h"])),
            maybe("prewarm", BOOL),
        ]),
    ),
    maybe("promptCacheRetention", Shape::Nullable(&RETENTION_REF)),
    maybe("reasoningEffort", TEXT_OR_NULL),
    maybe("reasoningEffortUpdate", EFFORTS),
    maybe("reasoningMode", Shape::One(&["standard", "pro"])),
    maybe(
        "reasoningContext",
        Shape::One(&["auto", "current_turn", "all_turns"]),
    ),
    maybe("reasoningSummary", TEXT_OR_NULL),
    maybe("safetyIdentifier", TEXT_OR_NULL),
    maybe("serviceTier", Shape::Nullable(&TIERS_REF)),
    maybe("store", BOOL_OR_NULL),
    maybe("passThroughUnsupportedFiles", BOOL),
    maybe("strictJsonSchema", BOOL_OR_NULL),
    maybe("textVerbosity", Shape::Nullable(&VERBOSITY_REF)),
    maybe("textFormat", Shape::Any),
    maybe("truncation", Shape::Nullable(&TRUNCATION)),
    maybe("user", TEXT_OR_NULL),
    maybe("systemMessageMode", SYSTEM_MODE),
    maybe("forceReasoning", BOOL),
    maybe("contextManagement", Shape::Nullable(&COMPACTIONS)),
    maybe(
        "allowedTools",
        Shape::Object(&[
            need("toolNames", Shape::List(&TEXT_REF)),
            maybe("mode", Shape::One(&["auto", "required"])),
        ]),
    ),
]);
static REASONED: Shape = Shape::Object(&[
    maybe("itemId", TEXT_OR_NULL),
    maybe("reasoningEncryptedContent", TEXT_OR_NULL),
]);

fn settings(host: Host, ask: &Ask) -> Result<Value, String> {
    let own = host.key(ask.model);
    let given = |key: &str| ask.options.get(key).is_some_and(|value| !value.is_null());
    let key = if given(own) { own } else { "openai" };
    let found = super::settings(ask.options, key, &SETTINGS)?;
    let found = found.unwrap_or_else(|| json!({}));
    let most = found["logprobs"].as_f64();
    let few = found["allowedTools"]["toolNames"].as_array();
    if most.is_some_and(|most| !(1.0..=20.0).contains(&most)) || few.is_some_and(Vec::is_empty) {
        return Err(format!("invalid {key} provider options"));
    }
    if found.get("textFormat").is_some() {
        return Err(unsupported("textFormat"));
    }
    Ok(found)
}

struct Writer<'a> {
    key: &'static str,
    host: Host,
    system_role: Option<&'a str>,
    reasons: bool,
    store: bool,
    any_file: bool,
    in_conversation: bool,
    continues: bool,
    input: Vec<Value>,
}

fn reference(id: &Value) -> Value {
    json!({ "type": "item_reference", "id": id })
}

fn present(value: &Value) -> Option<&Value> {
    Some(value).filter(|value| !value.is_null())
}

impl Writer<'_> {
    fn message(&self, role: &str, content: Value) -> Value {
        match self.host {
            Host::Foundry => json!({ "type": "message", "role": role, "content": content }),
            _ => json!({ "role": role, "content": content }),
        }
    }

    fn file(&self, part: &Value, index: usize) -> Result<Value, String> {
        let media = match part["mediaType"].as_str().unwrap_or_default() {
            "image/*" => "image/jpeg",
            media => media,
        };
        let data = part["data"].as_str().unwrap_or_default();
        let inline = || format!("data:{media};base64,{data}");
        let (url, held) = (is_url(data), self.host.holds_file(data));
        if media.starts_with("image/") {
            return Ok(match held {
                true => json!({ "type": "input_image", "file_id": data }),
                false => {
                    let url = if url { data.to_owned() } else { inline() };
                    json!({ "type": "input_image", "image_url": url })
                }
            });
        }
        if url {
            return Ok(json!({ "type": "input_file", "file_url": data }));
        }
        let pdf = media == "application/pdf";
        if !pdf && !self.any_file {
            return Err(unsupported(&format!("file part media type {media}")));
        }
        if held {
            return Ok(json!({ "type": "input_file", "file_id": data }));
        }
        let name = part["filename"].as_str().map(str::to_owned);
        let end = if pdf { ".pdf" } else { "" };
        let name = name.unwrap_or_else(|| format!("part-{index}{end}"));
        Ok(json!({ "type": "input_file", "filename": name, "file_data": inline() }))
    }

    fn user(&mut self, message: &Value) -> Result<(), String> {
        let content = parts(message)
            .enumerate()
            .map(|(index, part)| match part["type"] == "text" {
                true => Ok(json!({ "type": "input_text", "text": part["text"] })),
                false => self.file(part, index),
            })
            .collect::<Result<Value, _>>()?;
        self.input.push(self.message("user", content));
        Ok(())
    }

    fn text(&mut self, part: &Value, after_reasoning: bool) {
        let own = &part["providerOptions"][self.key];
        let id = present(&own["itemId"]);
        if self.in_conversation && id.is_some() {
            return;
        }
        let id = id.filter(|_| !self.reasons || after_reasoning);
        if let Some(id) = id.filter(|_| self.store) {
            return self.input.push(reference(id));
        }
        let content = json!([{ "type": "output_text", "text": part["text"] }]);
        let mut message = self.message("assistant", content);
        for (name, value) in [("id", id), ("phase", present(&own["phase"]))] {
            if let Some(value) = value {
                message[name] = value.clone();
            }
        }
        self.input.push(message);
    }

    fn call(&mut self, part: &Value) {
        let own = &part["providerOptions"][self.key];
        let id = present(&own["itemId"]);
        if self.in_conversation && id.is_some() {
            return;
        }
        if part["providerExecuted"] == true {
            self.input.extend(id.filter(|_| self.store).map(reference));
            return;
        }
        let mut call = json!({
            "type": "function_call",
            "call_id": part["toolCallId"],
            "name": part["toolName"],
            "arguments": arguments(&part["input"]),
        });
        for name in ["async", "namespace"] {
            if let Some(value) = present(&own[name]) {
                call[name] = value.clone();
            }
        }
        self.input.push(call);
    }

    fn hosted_result(&mut self, part: &Value) {
        let output = &part["output"];
        let denied = output["type"] == "execution-denied"
            || output["type"] == "json" && output["value"]["type"] == "execution-denied";
        if denied || self.in_conversation || !self.store {
            return;
        }
        let id = present(&part["providerOptions"][self.key]["itemId"]);
        self.input
            .push(reference(id.unwrap_or(&part["toolCallId"])));
    }

    fn compacted(&mut self, own: &Value) {
        if self.in_conversation {
            return;
        }
        if self.store {
            return self.input.push(reference(&own["itemId"]));
        }
        if own["encryptedContent"].is_string() {
            self.input.push(json!({
                "type": "compaction",
                "id": own["itemId"],
                "encrypted_content": own["encryptedContent"],
            }));
        }
    }

    fn reasoning(&mut self, part: &Value, seen: &mut HashMap<String, usize>) -> Result<(), String> {
        let options = part["providerOptions"].as_object();
        let own = options.map(|options| super::settings(options, self.key, &REASONED));
        let own = own.transpose()?.flatten().unwrap_or_default();
        let (id, hidden) = (&own["itemId"], &own["reasoningEncryptedContent"]);
        let mut summary = Vec::new();
        if part["text"].as_str().is_some_and(|text| !text.is_empty()) {
            summary.push(json!({ "type": "summary_text", "text": part["text"] }));
        }
        let Some(id) = id.as_str() else {
            if !hidden.is_null() {
                self.input.push(json!({
                    "type": "reasoning",
                    "encrypted_content": hidden,
                    "summary": summary,
                }));
            }
            return Ok(());
        };
        if self.in_conversation || self.continues {
            return Ok(());
        }
        if let Some(at) = seen.get(id) {
            let known = &mut self.input[*at];
            if self.store {
                return Ok(());
            }
            if let Some(kept) = known["summary"].as_array_mut() {
                kept.extend(summary);
            }
            if !hidden.is_null() {
                known["encrypted_content"] = hidden.clone();
            }
            return Ok(());
        }
        seen.insert(id.to_owned(), self.input.len());
        self.input.push(match self.store {
            true => reference(&id.into()),
            false => json!({
                "type": "reasoning",
                "id": id,
                "encrypted_content": hidden,
                "summary": summary,
            }),
        });
        Ok(())
    }

    fn assistant(&mut self, message: &Value) -> Result<(), String> {
        let mut seen = HashMap::new();
        let mut reasoned = false;
        for part in parts(message) {
            match part["type"].as_str() {
                Some("text") => self.text(part, reasoned),
                Some("tool-call") => self.call(part),
                Some("tool-result") => self.hosted_result(part),
                Some("reasoning") => {
                    let own = &part["providerOptions"][self.key];
                    if own["type"] == "compaction" && own["itemId"].is_string() {
                        self.compacted(own);
                        continue;
                    }
                    reasoned = true;
                    self.reasoning(part, &mut seen)?;
                }
                _ => {}
            }
        }
        Ok(())
    }

    fn result(&mut self, part: &Value) {
        let output = &part["output"];
        let said = match output["type"].as_str() {
            Some("text" | "error-text") => output["value"].clone(),
            Some("execution-denied") => {
                let reason = output["reason"].as_str();
                reason.unwrap_or("Tool call execution denied.").into()
            }
            Some("content") => {
                let items = output["value"].as_array().into_iter().flatten();
                items.filter_map(shown).collect()
            }
            _ => stringify(&output["value"]).into(),
        };
        self.input.push(json!({
            "type": "function_call_output",
            "call_id": part["toolCallId"],
            "output": said,
        }));
    }

    fn write(mut self, prompt: &[Value]) -> Result<Vec<Value>, String> {
        for message in prompt {
            match message["role"].as_str() {
                Some("system") => {
                    let system = self
                        .system_role
                        .map(|role| self.message(role, message["content"].clone()));
                    self.input.extend(system);
                }
                Some("user") => self.user(message)?,
                Some("assistant") => self.assistant(message)?,
                _ => {
                    for part in parts(message).filter(|part| part["type"] == "tool-result") {
                        self.result(part);
                    }
                }
            }
        }
        if !self.store {
            self.input
                .retain(|item| item["type"] != "reasoning" || !item["encrypted_content"].is_null());
        }
        Ok(self.input)
    }
}

fn shown(item: &Value) -> Option<Value> {
    let inline = || {
        let [media, data] = ["mediaType", "data"].map(|name| item[name].as_str());
        let [media, data] = [media, data].map(Option::unwrap_or_default);
        format!("data:{media};base64,{data}")
    };
    Some(match item["type"].as_str()? {
        "text" => json!({ "type": "input_text", "text": item["text"] }),
        "image-data" => json!({ "type": "input_image", "image_url": inline() }),
        "image-url" => json!({ "type": "input_image", "image_url": item["url"] }),
        "file-url" => json!({ "type": "input_file", "file_url": item["url"] }),
        "file-data" => {
            let name = item["filename"].as_str().unwrap_or("data");
            json!({ "type": "input_file", "filename": name, "file_data": inline() })
        }
        _ => return None,
    })
}

fn tool(tool: &Value) -> Value {
    let mut out = json!({ "type": "function", "name": tool["name"] });
    for (name, from) in [
        ("description", "description"),
        ("parameters", "inputSchema"),
        ("strict", "strict"),
    ] {
        if let Some(value) = tool.get(from) {
            out[name] = value.clone();
        }
    }
    out
}

fn choice(ask: &Ask, settings: &Value) -> Value {
    let Some(allowed) = settings.get("allowedTools") else {
        return ask.tool_choice.unwrap_or("auto").into();
    };
    let names = allowed["toolNames"].as_array().into_iter().flatten();
    let tools = names.map(|name| json!({ "type": "function", "name": name }));
    json!({
        "type": "allowed_tools",
        "mode": allowed["mode"].as_str().unwrap_or("auto"),
        "tools": tools.collect::<Value>(),
    })
}

fn renamed<const N: usize>(from: &Value, names: [(&str, &str); N]) -> Value {
    let mut out = json!({});
    for (name, old) in names {
        if let Some(value) = from.get(old) {
            out[name] = value.clone();
        }
    }
    out
}

pub fn request(host: Host, ask: &Ask) -> Result<Made, String> {
    let id = ask.model.api.id.as_str();
    let mut settings = settings(host, ask)?;
    let traits = traits(id);
    let reasons = settings["forceReasoning"].as_bool();
    let reasons = reasons.unwrap_or(traits.reasons);
    let sampled = !reasons || traits.samples(&settings);
    if traits.effort(&settings).is_none() {
        settings["reasoningEffort"] = Value::Null;
    }

    let writer = Writer {
        key: host.key(ask.model),
        host,
        system_role: system_role(&settings, reasons || traits.reasons),
        reasons,
        store: settings["store"] != false,
        any_file: settings["passThroughUnsupportedFiles"] == true,
        in_conversation: !settings["conversation"].is_null(),
        continues: !settings["previousResponseId"].is_null(),
        input: Vec::with_capacity(ask.prompt.len()),
    };
    let mut input = writer.write(ask.prompt)?;
    let steady = settings["reasoningMode"] != "pro"
        && settings["contextManagement"].is_null()
        && settings["truncation"] != "auto";
    let update = settings.get("reasoningEffortUpdate");
    if let Some(effort) = update.filter(|_| traits.newest && steady) {
        let update = json!({ "type": "configuration_update", "reasoning": { "effort": effort } });
        input.insert(0, update);
    }

    let mut include = present(&settings["include"])
        .and_then(Value::as_array)
        .cloned();
    let mut add = |name: &str| {
        let include = include.get_or_insert_default();
        if !include.iter().any(|known| known == name) {
            include.push(name.into());
        }
    };
    let mut logprobs = match &settings["logprobs"] {
        Value::Bool(true) => Some(Value::from(20)),
        Value::Number(count) => Some(Value::Number(count.clone())),
        _ => None,
    };
    if logprobs.is_some() {
        add(LOGPROBS_SHOWN);
    }
    if settings["store"] == false && reasons {
        add(ENCRYPTED);
    }
    if reasons && traits.newest {
        let had = |include: &Vec<Value>| include.iter().any(|name| name == LOGPROBS_SHOWN);
        if logprobs.is_some() || include.as_ref().is_some_and(had) {
            logprobs = None;
            let kept = include.take().unwrap_or_default().into_iter();
            let kept: Vec<_> = kept.filter(|name| name != LOGPROBS_SHOWN).collect();
            include = Some(kept).filter(|kept| !kept.is_empty());
        }
    }
    let include = include.map(Value::from);
    let include = include.or_else(|| {
        settings
            .get("include")
            .filter(|list| list.is_null())
            .cloned()
    });

    let given = |name: &str| settings.get(name).cloned();
    let number = |value: Option<f64>| value.map(Value::from);
    let mut draft = Draft::default();
    draft.set("model", Some(id.into()));
    draft.set("input", Some(input.into()));
    draft.set("temperature", number(ask.temperature.filter(|_| sampled)));
    draft.set("top_p", number(ask.top_p.filter(|_| sampled)));
    draft.set("max_output_tokens", number(ask.max_output_tokens));
    let verbosity = present(&settings["textVerbosity"]);
    draft.set("text", verbosity.map(|kind| json!({ "verbosity": kind })));
    draft.set("conversation", given("conversation"));
    draft.set("max_tool_calls", given("maxToolCalls"));
    draft.set("metadata", given("metadata"));
    draft.set("parallel_tool_calls", given("parallelToolCalls"));
    draft.set("previous_response_id", given("previousResponseId"));
    draft.set("store", given("store"));
    draft.set("user", given("user"));
    draft.set("instructions", given("instructions"));
    draft.set("service_tier", traits.tier(&settings));
    draft.set("include", include);
    draft.set("prompt_cache_key", given("promptCacheKey"));
    let cache = settings.get("promptCacheOptions").map(|cache| {
        renamed(
            cache,
            [
                ("mode", "mode"),
                ("ttl", "ttl"),
                ("prewarm", "prewarm"),
                ("comparison_response_id", "comparisonResponseId"),
            ],
        )
    });
    draft.set("prompt_cache_options", cache);
    let retention = given("promptCacheRetention");
    let retention = retention.filter(|kept| kept.is_null() || !traits.newest);
    draft.set("prompt_cache_retention", retention);
    draft.set("safety_identifier", given("safetyIdentifier"));
    draft.set("top_logprobs", logprobs);
    draft.set("truncation", given("truncation"));
    let compactions = settings["contextManagement"].as_array().map(|list| {
        let list = list.iter();
        let names = [("type", "type"), ("compact_threshold", "compactThreshold")];
        list.map(|each| renamed(each, names)).collect::<Value>()
    });
    draft.set("context_management", compactions);
    let mut reasoning = json!({});
    for (name, from) in [
        ("effort", "reasoningEffort"),
        ("summary", "reasoningSummary"),
        ("mode", "reasoningMode"),
        ("context", "reasoningContext"),
    ] {
        if let Some(value) = present(&settings[from]) {
            reasoning[name] = value.clone();
        }
    }
    let reasoning = Some(reasoning).filter(|reasoning| reasons && *reasoning != json!({}));
    draft.set("reasoning", reasoning);
    if !ask.tools.is_empty() {
        draft.set("tools", Some(ask.tools.iter().map(tool).collect()));
        draft.set("tool_choice", Some(choice(ask, &settings)));
    }
    draft.set("stream", Some(true.into()));
    Ok(Made {
        body: stringify(&draft.done()),
        headers: Vec::new(),
    })
}

static PHASE: Shape = Shape::One(&["commentary", "final_answer"]);
const PROGRESS: Shape = Shape::One(&["in_progress", "completed", "incomplete"]);
static MESSAGE: Shape = Shape::Object(&[
    need("type", TEXT),
    need("id", TEXT),
    maybe("phase", Shape::Nullable(&PHASE)),
]);
static THOUGHT: Shape = Shape::Object(&[
    need("type", TEXT),
    need("id", TEXT),
    maybe("encrypted_content", TEXT_OR_NULL),
]);
static COMPACTED: Shape = Shape::Object(&[
    need("type", TEXT),
    need("id", TEXT),
    need("encrypted_content", TEXT),
]);
static CALL: Shape = Shape::Object(&[
    need("type", TEXT),
    need("id", TEXT),
    need("call_id", TEXT),
    need("name", TEXT),
    need("arguments", TEXT),
    maybe("async", BOOL_OR_NULL),
    maybe("namespace", TEXT_OR_NULL),
]);
static CALLED: Shape = Shape::Object(&[
    need("type", TEXT),
    need("id", TEXT),
    need("call_id", TEXT),
    need("name", TEXT),
    need("arguments", TEXT),
    maybe("async", BOOL_OR_NULL),
    need("status", PROGRESS),
    maybe("namespace", TEXT_OR_NULL),
]);
static CUSTOM: Shape = Shape::Object(&[
    need("type", TEXT),
    need("id", TEXT),
    need("call_id", TEXT),
    need("name", TEXT),
    need("input", TEXT),
    maybe("async", BOOL_OR_NULL),
]);
static CUSTOMISED: Shape = Shape::Object(&[
    need("type", TEXT),
    need("id", TEXT),
    need("call_id", TEXT),
    need("name", TEXT),
    need("input", TEXT),
    maybe("async", BOOL_OR_NULL),
    need("status", PROGRESS),
]);

static ITEM: Shape = Shape::Object(&[
    need("type", TEXT),
    need("output_index", NUMBER),
    need("item", Shape::Any),
]);
static DELTA: Shape = Shape::Object(&[
    need("type", TEXT),
    need("item_id", TEXT),
    need("output_index", NUMBER),
    need("delta", TEXT),
]);
static ARGUMENTS: Shape = Shape::Object(&[
    need("type", TEXT),
    need("item_id", TEXT),
    need("output_index", NUMBER),
    need("arguments", TEXT),
]);
static SAID: Shape = Shape::Object(&[
    need("type", TEXT),
    need("item_id", TEXT),
    need("delta", TEXT),
    maybe("logprobs", Shape::Nullable(&LOGPROBS)),
]);
static REFUSING: Shape = Shape::Object(&[
    need("type", TEXT),
    need("item_id", TEXT),
    maybe("output_index", NUMBER_OR_NULL),
    maybe("content_index", NUMBER_OR_NULL),
    need("delta", TEXT),
]);
static REFUSED: Shape = Shape::Object(&[
    need("type", TEXT),
    need("item_id", TEXT),
    maybe("output_index", NUMBER_OR_NULL),
    maybe("content_index", NUMBER_OR_NULL),
    need("refusal", TEXT),
]);
static SUMMARY: Shape = Shape::Object(&[
    need("type", TEXT),
    need("item_id", TEXT),
    need("summary_index", NUMBER),
]);
static SUMMARISED: Shape = Shape::Object(&[
    need("type", TEXT),
    need("item_id", TEXT),
    need("summary_index", NUMBER),
    need("delta", TEXT),
]);
static ANNOTATED: Shape = Shape::Object(&[
    need("type", TEXT),
    need(
        "annotation",
        Shape::Tagged(
            "type",
            &[
                (
                    "url_citation",
                    Shape::Object(&[
                        need("type", TEXT),
                        need("start_index", NUMBER),
                        need("end_index", NUMBER),
                        need("url", TEXT),
                        need("title", TEXT),
                    ]),
                ),
                (
                    "file_citation",
                    Shape::Object(&[
                        need("type", TEXT),
                        need("file_id", TEXT),
                        need("filename", TEXT),
                        need("index", NUMBER),
                    ]),
                ),
                (
                    "container_file_citation",
                    Shape::Object(&[
                        need("type", TEXT),
                        need("container_id", TEXT),
                        need("file_id", TEXT),
                        need("filename", TEXT),
                        need("start_index", NUMBER),
                        need("end_index", NUMBER),
                    ]),
                ),
                (
                    "file_path",
                    Shape::Object(&[
                        need("type", TEXT),
                        need("file_id", TEXT),
                        need("index", NUMBER),
                    ]),
                ),
            ],
        ),
    ),
]);
static CREATED: Shape = Shape::Object(&[
    need("type", TEXT),
    need(
        "response",
        Shape::Object(&[
            need("id", TEXT),
            need("created_at", NUMBER),
            need("model", TEXT),
            maybe("service_tier", TEXT_OR_NULL),
        ]),
    ),
]);
static DIAGNOSTICS: Shape = Shape::Object(&[
    need("type", TEXT),
    maybe("reason", TEXT_OR_NULL),
    maybe("cache_missed_tokens", NUMBER_OR_NULL),
    maybe("comparison_reusable_tokens", NUMBER_OR_NULL),
]);
static INCOMPLETE: Shape = Shape::Object(&[need("reason", TEXT)]);
static WRITTEN: Shape = Shape::Object(&[
    maybe("ttl_30m_tokens", NUMBER_OR_NULL),
    maybe("ttl_12h_tokens", NUMBER_OR_NULL),
]);
static READ: Shape = Shape::Object(&[
    maybe("cached_tokens", NUMBER_OR_NULL),
    maybe("cache_write_tokens", NUMBER_OR_NULL),
    maybe("cache_write_tokens_details", Shape::Nullable(&WRITTEN)),
    maybe("orchestration_input_tokens", NUMBER_OR_NULL),
    maybe("orchestration_input_cached_tokens", NUMBER_OR_NULL),
]);
static MADE: Shape = Shape::Object(&[
    maybe("reasoning_tokens", NUMBER_OR_NULL),
    maybe("orchestration_output_tokens", NUMBER_OR_NULL),
]);
static USAGE: Shape = Shape::Object(&[
    need("input_tokens", NUMBER),
    maybe("input_tokens_details", Shape::Nullable(&READ)),
    need("output_tokens", NUMBER),
    maybe("output_tokens_details", Shape::Nullable(&MADE)),
    maybe("total_tokens", NUMBER),
]);
static CONTEXT: Shape = Shape::Object(&[maybe("context", TEXT_OR_NULL)]);
static FINISHED: Shape = Shape::Object(&[
    need("type", TEXT),
    need(
        "response",
        Shape::Object(&[
            maybe("prompt_cache_diagnostics", Shape::Nullable(&DIAGNOSTICS)),
            maybe("incomplete_details", Shape::Nullable(&INCOMPLETE)),
            maybe("usage", Shape::Nullable(&USAGE)),
            maybe("reasoning", Shape::Nullable(&CONTEXT)),
            maybe("service_tier", TEXT_OR_NULL),
        ]),
    ),
]);
static FAULT: Shape = Shape::Object(&[maybe("code", TEXT_OR_NULL), need("message", TEXT)]);
static FAILED: Shape = Shape::Object(&[
    need("type", TEXT),
    need("sequence_number", NUMBER),
    need(
        "response",
        Shape::Object(&[
            maybe("prompt_cache_diagnostics", Shape::Nullable(&DIAGNOSTICS)),
            maybe("error", Shape::Nullable(&FAULT)),
            maybe("incomplete_details", Shape::Nullable(&INCOMPLETE)),
            maybe("usage", Shape::Nullable(&USAGE)),
            maybe("reasoning", Shape::Nullable(&CONTEXT)),
            maybe("service_tier", TEXT_OR_NULL),
        ]),
    ),
]);
static ERRORED: Shape = Shape::First(&[
    Shape::Object(&[
        need("type", TEXT),
        need("sequence_number", NUMBER),
        need(
            "error",
            Shape::Object(&[
                need("type", TEXT),
                maybe("code", TEXT_OR_NULL),
                need("message", TEXT),
                maybe("param", TEXT_OR_NULL),
            ]),
        ),
    ]),
    Shape::Object(&[
        need("type", TEXT),
        need("sequence_number", NUMBER),
        maybe("code", TEXT_OR_NULL),
        need("message", TEXT),
        maybe("param", TEXT_OR_NULL),
    ]),
]);

const PARALLEL: &str = "parallel";
const MISMATCH: &str = "Received a Chat Completions stream while using the OpenAI Responses API. The default OpenAI provider model uses the Responses API. If your custom baseURL targets a Chat Completions-compatible endpoint, use openai.chat('model-id') or createOpenAI(...).chat('model-id') instead. You can also use @ai-sdk/openai-compatible for OpenAI-compatible providers.";

struct Open {
    index: f64,
    id: String,
    name: String,
    async_call: Option<Value>,
    held: Option<Vec<String>>,
}

#[derive(PartialEq)]
enum Part {
    Active,
    Ready,
    Done,
}

struct Thought {
    hidden: Value,
    parts: Vec<(f64, Part)>,
}

pub struct Stream {
    key: &'static str,
    tools: Vec<String>,
    keeps_logprobs: bool,
    store: bool,
    opened: bool,
    open: Vec<Open>,
    phase: Value,
    annotations: Vec<Value>,
    thoughts: HashMap<String, Thought>,
    called: bool,
    refused: bool,
    reason: FinishReason,
    raw: Option<String>,
    usage: Value,
    response: Value,
    logprobs: Vec<Value>,
    tier: Value,
    context: Value,
    diagnostics: Value,
}

fn whole(value: &Value) -> Broken {
    Broken::Text(format!(
        "Type validation failed: Value: {}.",
        stringify(value)
    ))
}

fn text(value: &Value) -> &str {
    value.as_str().unwrap_or_default()
}

fn thought_id(item: &str, index: f64) -> String {
    format!("{item}:{}", stringify(&index.into()))
}

fn finish_reason(raw: Option<&str>, called: bool, refused: bool) -> FinishReason {
    match raw {
        Some("max_output_tokens") => FinishReason::Length,
        Some("content_filter") => FinishReason::ContentFilter,
        _ if called => FinishReason::ToolCalls,
        None if refused => FinishReason::ContentFilter,
        None => FinishReason::Stop,
        Some(_) => FinishReason::Unknown,
    }
}

impl Stream {
    pub fn new(host: Host, ask: &Ask) -> Stream {
        let key = host.key(ask.model);
        let own = ask.options.get(key).unwrap_or(&Value::Null);
        let shared = ask.options.get("openai").unwrap_or(&Value::Null);
        let used = if own.is_null() { shared } else { own };
        let names = ask.tools.iter().filter_map(|tool| tool["name"].as_str());
        Stream {
            key,
            tools: names.map(str::to_owned).collect(),
            keeps_logprobs: truthy(&own["logprobs"]),
            store: used["store"] == true,
            opened: false,
            open: Vec::new(),
            phase: Value::Null,
            annotations: Vec::new(),
            thoughts: HashMap::new(),
            called: false,
            refused: false,
            reason: FinishReason::Unknown,
            raw: None,
            usage: Value::Null,
            response: Value::Null,
            logprobs: Vec::new(),
            tier: Value::Null,
            context: Value::Null,
            diagnostics: Value::Null,
        }
    }

    fn own(&self, value: Value) -> Option<Value> {
        Some(json!({ self.key: value }))
    }

    fn broken(&self, frame: Value) -> Broken {
        match self.opened {
            true => failed(frame),
            false => refused(&frame),
        }
    }

    fn undeclared(&self, name: &str) -> bool {
        name == PARALLEL && !self.tools.iter().any(|tool| tool == PARALLEL)
    }

    fn opened_at(&mut self, index: f64) -> Option<&mut Open> {
        self.open.iter_mut().find(|open| open.index == index)
    }

    fn close(&mut self, index: f64) -> Option<Open> {
        let at = self.open.iter().position(|open| open.index == index)?;
        Some(self.open.remove(at))
    }

    fn added(&mut self, index: f64, item: &Value, step: &mut Step) {
        let id = text(&item["id"]);
        match text(&item["type"]) {
            "function_call" | "custom_tool_call" => {
                let (call, name) = (text(&item["call_id"]), text(&item["name"]));
                let held = item["type"] == "function_call" && self.undeclared(name);
                self.close(index);
                self.open.push(Open {
                    index,
                    id: call.to_owned(),
                    name: name.to_owned(),
                    async_call: present(&item["async"]).cloned(),
                    held: held.then(Vec::new),
                });
                if !held {
                    step.input_start(call, name, None);
                }
            }
            "message" => {
                self.annotations.clear();
                self.phase = item["phase"].clone();
                let mut own = json!({ "itemId": id });
                if !self.phase.is_null() {
                    own["phase"] = self.phase.clone();
                }
                step.text_start(id, self.own(own));
            }
            "reasoning" => {
                let hidden = item["encrypted_content"].clone();
                let own = json!({ "itemId": id, "reasoningEncryptedContent": hidden });
                step.reasoning_start(&thought_id(id, 0.0), self.own(own));
                let parts = vec![(0.0, Part::Active)];
                self.thoughts
                    .insert(id.to_owned(), Thought { hidden, parts });
            }
            _ => {}
        }
    }

    fn done(&mut self, index: f64, item: &Value, step: &mut Step) -> Result<(), Broken> {
        let id = text(&item["id"]);
        match text(&item["type"]) {
            "message" => {
                let before = self.phase.take();
                let phase = present(&item["phase"]).or(present(&before));
                let mut own = json!({ "itemId": id });
                if let Some(phase) = phase {
                    own["phase"] = phase.clone();
                }
                if !self.annotations.is_empty() {
                    own["annotations"] = self.annotations.clone().into();
                }
                step.text_end(id, self.own(own))
            }
            "function_call" => {
                self.called(index, item, step);
                Ok(())
            }
            "custom_tool_call" => {
                let open = self.close(index);
                self.called = true;
                let own = self.call_metadata(item, open.as_ref());
                let call = text(&item["call_id"]);
                step.input_end(call, None);
                step.call(call, text(&item["name"]), &stringify(&item["input"]), own);
                Ok(())
            }
            "reasoning" => {
                let Some(thought) = self.thoughts.remove(id) else {
                    return Err(whole(item));
                };
                let hidden = &item["encrypted_content"];
                let own = json!({ "itemId": id, "reasoningEncryptedContent": hidden });
                for (index, part) in thought.parts {
                    if part != Part::Done {
                        step.reasoning_end(&thought_id(id, index), self.own(own.clone()))?;
                    }
                }
                Ok(())
            }
            "compaction" => {
                let own = json!({
                    "type": "compaction",
                    "itemId": id,
                    "encryptedContent": item["encrypted_content"],
                });
                step.reasoning_start(id, self.own(own.clone()));
                step.reasoning_end(id, self.own(own))
            }
            _ => Ok(()),
        }
    }

    fn call_metadata(&self, item: &Value, open: Option<&Open>) -> Option<Value> {
        let mut own = json!({ "itemId": item["id"] });
        let earlier = open.and_then(|open| open.async_call.as_ref());
        if let Some(value) = present(&item["async"]).or(earlier) {
            own["async"] = value.clone();
        }
        if let Some(namespace) = present(&item["namespace"]) {
            own["namespace"] = namespace.clone();
        }
        self.own(own)
    }

    fn called(&mut self, index: f64, item: &Value, step: &mut Step) {
        let open = self.close(index);
        self.called = true;
        let [id, name, input] = ["call_id", "name", "arguments"].map(|name| text(&item[name]));
        let holds = match &open {
            Some(open) => open.held.is_some(),
            None => self.undeclared(name),
        };
        if holds {
            if let Some(calls) = self.expanded(name, input) {
                return self.expand(item, calls, step);
            }
            step.input_start(id, name, None);
            let held = open.as_ref().and_then(|open| open.held.as_deref());
            match held.unwrap_or_default() {
                [] if input.is_empty() => {}
                [] => step.input(id, input),
                held => held.iter().for_each(|text| step.input(id, text)),
            }
        }
        let namespace = present(&item["namespace"]);
        let namespace = namespace.and_then(|name| self.own(json!({ "namespace": name })));
        step.input_end(id, namespace);
        step.call(id, name, input, self.call_metadata(item, open.as_ref()));
    }

    fn expanded(&self, name: &str, input: &str) -> Option<Vec<(String, String)>> {
        if !self.undeclared(name) {
            return None;
        }
        let input = read(input).ok()?;
        let uses = input.get("tool_uses")?.as_array();
        let uses = uses.filter(|uses| !uses.is_empty())?.iter();
        uses.map(|each| {
            let name = each["recipient_name"]
                .as_str()?
                .strip_prefix("functions.")?;
            let input = Some(&each["parameters"]).filter(|input| input.is_object())?;
            let known = !name.is_empty() && self.tools.iter().any(|tool| tool == name);
            known.then(|| (name.to_owned(), stringify(input)))
        })
        .collect()
    }

    fn expand(&self, item: &Value, calls: Vec<(String, String)>, step: &mut Step) {
        let count = calls.len();
        for (index, (name, input)) in calls.into_iter().enumerate() {
            let id = format!("{}_{index}", text(&item["call_id"]));
            let mut whole = json!({
                "itemId": item["id"],
                "toolCallId": item["call_id"],
                "toolName": item["name"],
            });
            if index == 0 {
                whole["input"] = item["arguments"].clone();
            }
            whole["index"] = index.into();
            whole["count"] = count.into();
            step.input_start(&id, &name, None);
            step.input(&id, &input);
            step.input_end(&id, None);
            let own = self.own(json!({ "parallelToolCall": whole }));
            step.call(&id, &name, &input, own);
        }
    }

    fn summary(&mut self, kind: &str, value: &Value, step: &mut Step) -> Result<(), Broken> {
        let id = text(&value["item_id"]);
        let index = value["summary_index"].as_f64().unwrap_or(0.0);
        let own = json!({ self.key: { "itemId": id } });
        if kind == "delta" {
            return step.reasoning(&thought_id(id, index), text(&value["delta"]), Some(own));
        }
        if kind == "added" && index <= 0.0 {
            return Ok(());
        }
        if kind == "done" && self.store {
            step.reasoning_end(&thought_id(id, index), Some(own.clone()))?;
        }
        let Some(thought) = self.thoughts.get_mut(id) else {
            return Err(whole(value));
        };
        let state = match kind {
            "added" => Part::Active,
            _ if self.store => Part::Done,
            _ => Part::Ready,
        };
        match thought.parts.iter_mut().find(|(known, _)| *known == index) {
            Some((_, known)) => *known = state,
            None => {
                let at = thought.parts.partition_point(|(known, _)| *known < index);
                thought.parts.insert(at, (index, state));
            }
        }
        if kind == "done" {
            return Ok(());
        }
        for (index, part) in &mut thought.parts {
            if *part == Part::Ready {
                *part = Part::Done;
                step.reasoning_end(&thought_id(id, *index), Some(own.clone()))?;
            }
        }
        let own = json!({ "itemId": id, "reasoningEncryptedContent": thought.hidden });
        step.reasoning_start(&thought_id(id, index), Some(json!({ self.key: own })));
        Ok(())
    }

    fn finished(&mut self, response: &mut Value) {
        self.diagnostics = response["prompt_cache_diagnostics"].take();
        self.usage = response["usage"].take();
        if let Some(context) = present(&response["reasoning"]["context"]) {
            self.context = context.clone();
        }
        let raw = response["incomplete_details"]["reason"].as_str();
        self.raw = raw.map(str::to_owned);
    }

    fn item(&mut self, value: Value, done: bool, step: &mut Step) -> Result<(), Broken> {
        let Some(kind) = value["item"]["type"].as_str() else {
            return Err(whole(&value));
        };
        let shape = match (kind, done) {
            ("message", _) => &MESSAGE,
            ("reasoning", _) => &THOUGHT,
            ("function_call", false) => &CALL,
            ("function_call", true) => &CALLED,
            ("custom_tool_call", false) => &CUSTOM,
            ("custom_tool_call", true) => &CUSTOMISED,
            ("compaction", false) => &THOUGHT,
            ("compaction", true) => &COMPACTED,
            _ => return Ok(()),
        };
        let entry = valid(&value, &ITEM)?;
        let Some(item) = accept(entry["item"].clone(), shape) else {
            return Err(whole(&value));
        };
        self.opened = true;
        let index = entry["output_index"].as_f64().unwrap_or(0.0);
        if done {
            return self.done(index, &item, step);
        }
        self.added(index, &item, step);
        Ok(())
    }
}

impl Format for Stream {
    fn frame(&mut self, value: Value, step: &mut Step) -> Result<(), Broken> {
        let Some(kind) = value["type"].as_str().map(str::to_owned) else {
            if value["choices"].is_array() {
                return Err(Broken::Refused {
                    message: MISMATCH.to_owned(),
                    status: None,
                    body: stringify(&value),
                    retryable: false,
                });
            }
            return Err(whole(&value));
        };
        match kind.as_str() {
            "response.created" => {
                let created = valid(&value, &CREATED)?;
                self.response = created["response"]["id"].clone();
                step.start();
                return Ok(());
            }
            "error" => {
                let error = valid(&value, &ERRORED)?;
                return Err(self.broken(error));
            }
            "response.failed" => {
                let mut frame = valid(&value, &FAILED)?;
                let response = &mut frame["response"];
                if let Some(usage) = response.get_mut("usage") {
                    *usage = value["response"]["usage"].clone();
                }
                if !response["error"].is_null() {
                    if self.opened {
                        let names = ["error", "incomplete_details", "service_tier"];
                        *response = renamed(response, names.map(|name| (name, name)));
                    }
                    return Err(self.broken(frame));
                }
                self.finished(response);
                let raw = self.raw.as_deref().filter(|raw| !raw.is_empty());
                self.reason = match raw {
                    Some(_) => finish_reason(raw, self.called, false),
                    None => FinishReason::Error,
                };
                self.raw.get_or_insert_with(|| "error".to_owned());
                return Ok(());
            }
            "response.output_item.added" => return self.item(value, false, step),
            "response.output_item.done" => return self.item(value, true, step),
            _ => {}
        }
        let shape =
            match kind.as_str() {
                "response.output_text.delta" => &SAID,
                "response.refusal.delta" => &REFUSING,
                "response.refusal.done" => &REFUSED,
                "response.completed" | "response.incomplete" => &FINISHED,
                "response.function_call_arguments.delta"
                | "response.custom_tool_call_input.delta" => &DELTA,
                "response.function_call_arguments.done" => &ARGUMENTS,
                "response.output_text.annotation.added" => &ANNOTATED,
                "response.reasoning_summary_part.added"
                | "response.reasoning_summary_part.done" => &SUMMARY,
                "response.reasoning_summary_text.delta" => &SUMMARISED,
                _ => return Ok(()),
            };
        let mut value = valid(&value, shape)?;
        self.opened = true;
        match kind.as_str() {
            "response.output_text.delta" => {
                if self.keeps_logprobs && !value["logprobs"].is_null() {
                    self.logprobs.push(value["logprobs"].take());
                }
                step.text(text(&value["item_id"]), text(&value["delta"]), None)
            }
            "response.refusal.delta" => {
                self.refused = true;
                step.text(text(&value["item_id"]), text(&value["delta"]), None)
            }
            "response.refusal.done" => {
                self.refused = true;
                Ok(())
            }
            "response.completed" | "response.incomplete" => {
                let response = &mut value["response"];
                self.finished(response);
                self.reason = finish_reason(self.raw.as_deref(), self.called, self.refused);
                if response["service_tier"].is_string() {
                    self.tier = response["service_tier"].take();
                }
                Ok(())
            }
            "response.function_call_arguments.delta" | "response.custom_tool_call_input.delta" => {
                let index = value["output_index"].as_f64().unwrap_or(0.0);
                let delta = text(&value["delta"]);
                if let Some(open) = self.opened_at(index) {
                    match &mut open.held {
                        Some(held) => held.push(delta.to_owned()),
                        None => step.input(&open.id, delta),
                    }
                }
                Ok(())
            }
            "response.output_text.annotation.added" => {
                self.annotations.push(value["annotation"].take());
                step.start();
                Ok(())
            }
            "response.reasoning_summary_part.added" => self.summary("added", &value, step),
            "response.reasoning_summary_part.done" => self.summary("done", &value, step),
            "response.reasoning_summary_text.delta" => self.summary("delta", &value, step),
            _ => Ok(()),
        }
    }

    fn end(&mut self, step: &mut Step) -> Result<(), Broken> {
        self.open.sort_by(|a, b| a.index.total_cmp(&b.index));
        for open in std::mem::take(&mut self.open) {
            if let Some(held) = open.held {
                step.input_start(&open.id, &open.name, None);
                for text in held {
                    step.input(&open.id, &text);
                }
            }
        }
        let mut own = json!({ "responseId": self.response.take() });
        if !self.logprobs.is_empty() {
            own["logprobs"] = std::mem::take(&mut self.logprobs).into();
        }
        for (name, value) in [
            ("serviceTier", self.tier.take()),
            ("reasoningContext", self.context.take()),
            ("promptCacheDiagnostics", self.diagnostics.take()),
        ] {
            if !value.is_null() {
                own[name] = value;
            }
        }
        let raw = self.usage.take();
        let count = |value: &Value| value.as_f64().unwrap_or(0.0);
        let cached = &raw["input_tokens_details"];
        let (input, output) = (count(&raw["input_tokens"]), count(&raw["output_tokens"]));
        let usage = match raw.is_null() {
            true => Usage::default(),
            false => Usage {
                input_tokens: Some(input),
                output_tokens: Some(output),
                total_tokens: Some(input + output),
                cache_read_input_tokens: Some(count(&cached["cached_tokens"])),
                cache_write_input_tokens: cached["cache_write_tokens"].as_f64(),
                reasoning_tokens: Some(count(&raw["output_tokens_details"]["reasoning_tokens"])),
                ..Usage::default()
            },
        };
        let metadata = json!({ self.key: own });
        step.finish(self.reason, self.raw.as_deref(), usage, metadata);
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_foundry_projects_name_the_item_type() {
        let sent = |host| {
            let writer = Writer {
                key: "azure",
                host,
                system_role: Some("system"),
                reasons: false,
                store: false,
                any_file: false,
                in_conversation: false,
                continues: false,
                input: Vec::new(),
            };
            let prompt = [json!({ "role": "system", "content": "a" })];
            writer.write(&prompt).unwrap().remove(0)
        };
        let plain = json!({ "role": "system", "content": "a" });
        assert_eq!(sent(Host::Azure), plain);
        let named = json!({ "type": "message", "role": "system", "content": "a" });
        assert_eq!(sent(Host::Foundry), named);
    }
}
