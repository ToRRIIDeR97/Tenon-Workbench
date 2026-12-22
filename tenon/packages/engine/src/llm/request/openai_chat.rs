use serde_json::{json, Value};

use super::*;

const ROUTE: &str = "OpenAI Chat";
const EFFORTS: &[&str] = &["none", "minimal", "low", "medium", "high", "xhigh"];

pub fn effort<'a>(route: &str, options: &'a Value) -> Lowered<Option<&'a str>> {
    match text(options, "reasoningEffort") {
        Some("max") => Err(format!("{route} does not support reasoning effort max")),
        effort => Ok(effort.filter(|effort| EFFORTS.contains(effort))),
    }
}

pub fn named_choice(
    route: &str,
    request: &Value,
    named: fn(&str) -> Value,
) -> Lowered<Option<Value>> {
    Ok(tool_choice(route, request)?.map(|choice| match choice {
        Choice::Auto => json!("auto"),
        Choice::None => json!("none"),
        Choice::Required => json!("required"),
        Choice::Tool(name) => named(name),
    }))
}

pub fn parameters(request: &Value, tool: &Value) -> Value {
    let target = text(&request["model"], "toolSchema");
    schema::openai_compatible(&tool["inputSchema"], target)
}

fn image(media: &Media) -> Value {
    json!({ "type": "image_url", "image_url": { "url": media.data_url() } })
}

fn text_part(text: &str) -> Value {
    json!({ "type": "text", "text": text })
}

fn user(message: &Value) -> Lowered<Value> {
    let parts = list(message, "content");
    if parts.iter().all(|part| kind(part) == "text") {
        return Ok(json!({ "role": "user", "content": joined(parts, "") }));
    }
    let content = parts.iter().map(|part| match kind(part) {
        "text" => Ok(text_part(text(part, "text").unwrap_or_default())),
        "media" => Ok(image(&media_part(ROUTE, part, IMAGES)?)),
        _ => Err(unsupported(ROUTE, "user", &["text", "media"])),
    });
    Ok(json!({ "role": "user", "content": content.collect::<Lowered<Value>>()? }))
}

fn assistant(message: &Value) -> Lowered<Value> {
    require(ROUTE, message, &["text", "reasoning", "tool-call"])?;
    let of = |wanted: &str| -> Vec<Value> {
        let parts = list(message, "content").iter();
        parts.filter(|part| kind(part) == wanted).cloned().collect()
    };
    let (texts, reasoning, calls) = (of("text"), of("reasoning"), of("tool-call"));
    let calls: Vec<Value> = calls
        .iter()
        .map(|part| {
            json!({
                "id": part["id"],
                "type": "function",
                "function": { "name": part["name"], "arguments": encode_json(&part["input"]) },
            })
        })
        .collect();
    let native = &message["native"]["openaiCompatible"];
    Ok(fields([
        ("role", Some(json!("assistant"))),
        (
            "content",
            Some(match texts.is_empty() {
                true => Value::Null,
                false => joined(&texts, "\n").into(),
            }),
        ),
        ("tool_calls", (!calls.is_empty()).then_some(calls.into())),
        (
            "reasoning_content",
            match reasoning.is_empty() {
                true => text(native, "reasoning_content").map(Value::from),
                false => Some(joined(&reasoning, "").into()),
            },
        ),
    ]))
}

fn tool(message: &Value, messages: &mut Vec<Value>, images: &mut Vec<Value>) -> Lowered<()> {
    for part in list(message, "content") {
        if kind(part) != "tool-result" {
            return Err(unsupported(ROUTE, "tool", &["tool-result"]));
        }
        let result = &part["result"];
        let content = if kind(result) == "content" {
            let mut texts = Vec::new();
            for item in list(result, "value") {
                match kind(item) {
                    "text" => texts.push(text(item, "text").unwrap_or_default()),
                    _ => images.push(image(&tool_file(ROUTE, item, IMAGES)?)),
                }
            }
            texts.join("\n")
        } else {
            tool_result_text(part)
        };
        messages.push(json!({ "role": "tool", "tool_call_id": part["id"], "content": content }));
    }
    Ok(())
}

fn flush(messages: &mut Vec<Value>, images: &mut Vec<Value>) {
    if !images.is_empty() {
        messages.push(json!({ "role": "user", "content": std::mem::take(images) }));
    }
}

fn messages(request: &Value) -> Lowered<Vec<Value>> {
    let mut messages = Vec::new();
    let mut images = Vec::new();
    let system = list(request, "system");
    if !system.is_empty() {
        messages.push(json!({ "role": "system", "content": joined(system, "\n") }));
    }
    for message in list(request, "messages") {
        match role(message) {
            "system" => {
                let update = system_update(ROUTE, message)?;
                if !images.is_empty() {
                    images.push(text_part(&update));
                    flush(&mut messages, &mut images);
                    continue;
                }
                let previous = messages.last_mut().filter(|last| last["role"] == "user");
                match previous.map(|previous| &mut previous["content"]) {
                    Some(Value::String(content)) => {
                        content.push('\n');
                        content.push_str(&update);
                    }
                    Some(Value::Array(content)) => content.push(text_part(&update)),
                    _ => messages.push(json!({ "role": "user", "content": update })),
                }
            }
            "tool" => tool(message, &mut messages, &mut images)?,
            role => {
                flush(&mut messages, &mut images);
                messages.push(match role {
                    "user" => user(message)?,
                    _ => assistant(message)?,
                });
            }
        }
    }
    flush(&mut messages, &mut images);
    Ok(messages)
}

pub fn body(request: &Value) -> Lowered<Value> {
    let messages = messages(request)?;
    let tools = list(request, "tools");
    let tools = (!tools.is_empty()).then(|| {
        let tools = tools.iter().map(|tool| {
            json!({
                "type": "function",
                "function": {
                    "name": tool["name"],
                    "description": tool["description"],
                    "parameters": parameters(request, tool),
                },
            })
        });
        tools.collect::<Value>()
    });
    let choice = named_choice(
        ROUTE,
        request,
        |name| json!({ "type": "function", "function": { "name": name } }),
    )?;
    let options = &request["providerOptions"]["openai"];
    let effort = effort(ROUTE, options)?;
    let generation = |name: &str| setting(request, "generation", name);
    Ok(fields([
        ("model", string(&request["model"], "id")),
        ("messages", Some(messages.into())),
        ("tools", tools),
        ("tool_choice", choice),
        ("stream", Some(json!(true))),
        ("stream_options", Some(json!({ "include_usage": true }))),
        ("store", options["store"].as_bool().map(Value::from)),
        ("reasoning_effort", effort.map(Value::from)),
        ("max_tokens", generation("maxTokens")),
        ("temperature", generation("temperature")),
        ("top_p", generation("topP")),
        ("frequency_penalty", generation("frequencyPenalty")),
        ("presence_penalty", generation("presencePenalty")),
        ("seed", generation("seed")),
        ("stop", generation("stop")),
    ]))
}
