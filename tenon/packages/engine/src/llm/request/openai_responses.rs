use std::collections::{HashMap, HashSet};

use serde_json::{json, Value};

use super::openai_chat::{effort, named_choice, parameters};
use super::*;

const ROUTE: &str = "OpenAI Responses";
const INCLUDABLE: &[&str] = &[
    "file_search_call.results",
    "web_search_call.results",
    "web_search_call.action.sources",
    "message.input_image.image_url",
    "computer_call_output.output.image_url",
    "code_interpreter_call.outputs",
    "reasoning.encrypted_content",
    "message.output_text.logprobs",
];

fn input_text(text: &str) -> Value {
    json!({ "type": "input_text", "text": text })
}

fn input_image(media: &Media) -> Value {
    json!({ "type": "input_image", "image_url": media.data_url() })
}

fn user_part(part: &Value) -> Lowered<Value> {
    match kind(part) {
        "text" => Ok(input_text(text(part, "text").unwrap_or_default())),
        "media" => Ok(input_image(&media_part(ROUTE, part, IMAGES)?)),
        _ => Err(unsupported(ROUTE, "user", &["text", "media"])),
    }
}

fn tool_output(part: &Value) -> Lowered<Value> {
    let result = &part["result"];
    if kind(result) != "content" {
        return Ok(tool_result_text(part).into());
    }
    let items = list(result, "value").iter().map(|item| match kind(item) {
        "text" => Ok(input_text(text(item, "text").unwrap_or_default())),
        _ => Ok(input_image(&tool_file(ROUTE, item, IMAGES)?)),
    });
    items.collect()
}

fn item_id(part: &Value) -> Option<&str> {
    filled(&part["providerMetadata"]["openai"], "itemId")
}

fn flush(input: &mut Vec<Value>, texts: &mut Vec<Value>) {
    if !texts.is_empty() {
        input.push(json!({ "role": "assistant", "content": std::mem::take(texts) }));
    }
}

fn assistant(message: &Value, stored: bool, input: &mut Vec<Value>) -> Lowered<()> {
    let mut texts = Vec::new();
    let mut replayed: HashMap<&str, usize> = HashMap::new();
    let mut references = HashSet::new();
    let mut hosted = HashSet::new();
    for part in list(message, "content") {
        let called = matches!(kind(part), "tool-result") && executed(part);
        if kind(part) != "text" && (called || matches!(kind(part), "reasoning" | "tool-call")) {
            flush(input, &mut texts);
        }
        match kind(part) {
            "text" => texts.push(json!({ "type": "output_text", "text": part["text"] })),
            "reasoning" => {
                let Some(id) = item_id(part) else { continue };
                if stored {
                    if references.insert(id) {
                        input.push(json!({ "type": "item_reference", "id": id }));
                    }
                    continue;
                }
                let index = *replayed.entry(id).or_insert_with(|| {
                    input.push(json!({ "type": "reasoning", "summary": [] }));
                    input.len() - 1
                });
                let item = &mut input[index];
                if let (Value::Array(summary), Some(text)) =
                    (&mut item["summary"], filled(part, "text"))
                {
                    summary.push(json!({ "type": "summary_text", "text": text }));
                }
                let openai = &part["providerMetadata"]["openai"];
                if let Some(encrypted) = text(openai, "reasoningEncryptedContent") {
                    item["encrypted_content"] = json!(encrypted);
                }
            }
            "tool-call" => {
                if !executed(part) {
                    input.push(json!({
                        "type": "function_call",
                        "call_id": part["id"],
                        "name": part["name"],
                        "arguments": encode_json(&part["input"]),
                    }));
                }
            }
            "tool-result" if called => {
                if let Some(id) = item_id(part) {
                    if hosted.insert(id) && stored {
                        input.push(json!({ "type": "item_reference", "id": id }));
                    }
                }
            }
            _ => {
                let types = ["text", "reasoning", "tool-call", "tool-result"];
                return Err(unsupported(ROUTE, "assistant", &types));
            }
        }
    }
    flush(input, &mut texts);
    Ok(())
}

fn input(request: &Value, stored: bool) -> Lowered<Vec<Value>> {
    let mut input: Vec<Value> = Vec::new();
    let system = list(request, "system");
    if !system.is_empty() {
        input.push(json!({ "role": "system", "content": joined(system, "\n") }));
    }
    for message in list(request, "messages") {
        let parts = list(message, "content");
        match role(message) {
            "system" => {
                let update = input_text(&system_update(ROUTE, message)?);
                let previous = input.last_mut().filter(|last| last["role"] == "user");
                match previous.map(|previous| &mut previous["content"]) {
                    Some(Value::Array(content)) => content.push(update),
                    _ => input.push(json!({ "role": "user", "content": [update] })),
                }
            }
            "user" => {
                let content = parts.iter().map(user_part).collect::<Lowered<Value>>()?;
                input.push(json!({ "role": "user", "content": content }));
            }
            "assistant" => assistant(message, stored, &mut input)?,
            _ => {
                for part in parts {
                    if kind(part) != "tool-result" {
                        return Err(unsupported(ROUTE, "tool", &["tool-result"]));
                    }
                    input.push(json!({
                        "type": "function_call_output",
                        "call_id": part["id"],
                        "output": tool_output(part)?,
                    }));
                }
            }
        }
    }
    if !stored {
        input.retain(|item| item["type"] != "reasoning" || item["encrypted_content"].is_string());
    }
    Ok(input)
}

pub fn body(request: &Value) -> Lowered<Value> {
    let options = &request["providerOptions"]["openai"];
    let effort = effort(ROUTE, options)?;
    let store = options["store"].as_bool();
    let input = input(request, store != Some(false))?;
    let one_of = |name: &str, allowed: &[&str]| {
        let found = text(options, name).filter(|found| allowed.contains(found));
        found.map(Value::from)
    };
    let summary = one_of("reasoningSummary", &["auto"]);
    let include: Vec<Value> = list(options, "include")
        .iter()
        .filter(|entry| {
            entry
                .as_str()
                .is_some_and(|entry| INCLUDABLE.contains(&entry))
        })
        .cloned()
        .collect();
    let tools = list(request, "tools");
    let tools = (!tools.is_empty()).then(|| {
        let tools = tools.iter().map(|tool| {
            json!({
                "type": "function",
                "name": tool["name"],
                "description": tool["description"],
                "parameters": parameters(request, tool),
                "strict": false,
            })
        });
        tools.collect::<Value>()
    });
    let choice = named_choice(
        ROUTE,
        request,
        |name| json!({ "type": "function", "name": name }),
    )?;
    Ok(fields([
        ("model", string(&request["model"], "id")),
        ("input", Some(input.into())),
        (
            "instructions",
            filled(options, "instructions").map(Value::from),
        ),
        ("tools", tools),
        ("tool_choice", choice),
        ("store", store.map(Value::from)),
        (
            "service_tier",
            one_of("serviceTier", &["auto", "default", "flex", "priority"]),
        ),
        (
            "prompt_cache_key",
            filled(options, "promptCacheKey").map(Value::from),
        ),
        ("include", (!include.is_empty()).then_some(include.into())),
        (
            "reasoning",
            (effort.is_some() || summary.is_some())
                .then(|| fields([("effort", effort.map(Value::from)), ("summary", summary)])),
        ),
        (
            "text",
            one_of("textVerbosity", &["low", "medium", "high"])
                .map(|verbosity| json!({ "verbosity": verbosity })),
        ),
        (
            "max_output_tokens",
            setting(request, "generation", "maxTokens"),
        ),
        ("temperature", setting(request, "generation", "temperature")),
        ("top_p", setting(request, "generation", "topP")),
        ("stream", Some(json!(true))),
    ]))
}
