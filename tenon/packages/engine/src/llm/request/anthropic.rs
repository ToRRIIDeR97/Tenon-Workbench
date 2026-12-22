use std::collections::HashSet;

use serde_json::{json, Value};

use super::*;

const ROUTE: &str = "Anthropic Messages";

struct Breakpoints {
    remaining: usize,
    dropped: usize,
}

impl Breakpoints {
    fn control(&mut self, item: &Value) -> Option<Value> {
        let cache = &item["cache"];
        if !matches!(text(cache, "type"), Some("ephemeral" | "persistent")) {
            return None;
        }
        if self.remaining == 0 {
            self.dropped += 1;
            return None;
        }
        self.remaining -= 1;
        let hour = cache["ttlSeconds"]
            .as_f64()
            .is_some_and(|ttl| ttl >= 3600.0);
        Some(fields([
            ("type", Some(json!("ephemeral"))),
            ("ttl", hour.then(|| json!("1h"))),
        ]))
    }

    fn text(&mut self, part: &Value) -> Value {
        fields([
            ("type", Some(json!("text"))),
            ("text", string(part, "text")),
            ("cache_control", self.control(part)),
        ])
    }
}

fn image(media: &Media) -> Value {
    json!({
        "type": "image",
        "source": { "type": "base64", "media_type": media.mime, "data": media.base64 },
    })
}

fn ends_in_server_tool(message: &Value) -> bool {
    role(message) == "assistant"
        && list(message, "content")
            .last()
            .is_some_and(|part| kind(part) == "tool-call" && executed(part))
}

fn native_update(request: &Value, messages: &[Value], index: usize) -> bool {
    let Some(previous) = index.checked_sub(1).map(|index| &messages[index]) else {
        return false;
    };
    text(&request["model"], "id") == Some("claude-opus-4-8")
        && (matches!(role(previous), "user" | "tool") || ends_in_server_tool(previous))
        && messages
            .get(index + 1)
            .is_none_or(|next| role(next) == "assistant")
}

fn splits_tool_results(messages: &[Value]) -> bool {
    let mut pending = HashSet::new();
    for message in messages {
        for part in list(message, "content") {
            let id = text(part, "id").unwrap_or_default();
            match (role(message), kind(part)) {
                ("assistant", "tool-call") if !executed(part) => {
                    pending.insert(id);
                }
                ("tool", "tool-result") => {
                    pending.remove(id);
                }
                _ => {}
            }
        }
    }
    !pending.is_empty()
}

fn tool_call(part: &Value) -> Value {
    let name = if executed(part) {
        "server_tool_use"
    } else {
        "tool_use"
    };
    fields([
        ("type", Some(json!(name))),
        ("id", string(part, "id")),
        ("name", string(part, "name")),
        ("input", part.get("input").cloned()),
    ])
}

fn server_tool_result(part: &Value) -> Lowered<Value> {
    let name = text(part, "name").unwrap_or_default();
    if !matches!(name, "web_search" | "code_execution" | "web_fetch") {
        return Err(format!(
            "{ROUTE} does not know how to round-trip server tool result for {name}"
        ));
    }
    Ok(fields([
        ("type", Some(json!(format!("{name}_tool_result")))),
        ("tool_use_id", string(part, "id")),
        ("content", part["result"].get("value").cloned()),
    ]))
}

fn assistant_part(part: &Value, breakpoints: &mut Breakpoints) -> Lowered<Value> {
    Ok(match kind(part) {
        "text" => breakpoints.text(part),
        "reasoning" => fields([
            ("type", Some(json!("thinking"))),
            ("thinking", string(part, "text")),
            (
                "signature",
                text(part, "encrypted")
                    .or_else(|| text(&part["providerMetadata"]["anthropic"], "signature"))
                    .map(Value::from),
            ),
        ]),
        "tool-call" => tool_call(part),
        "tool-result" if executed(part) => server_tool_result(part)?,
        _ => {
            return Err(format!(
                "{ROUTE} assistant messages only support text, reasoning, and tool-call content for now"
            ))
        }
    })
}

fn tool_result(part: &Value, breakpoints: &mut Breakpoints) -> Lowered<Value> {
    let result = &part["result"];
    let content = if kind(result) == "content" {
        let items = list(result, "value").iter().map(|item| match kind(item) {
            "text" => Ok(json!({ "type": "text", "text": item["text"] })),
            _ => Ok(image(&tool_file(ROUTE, item, IMAGES)?)),
        });
        items.collect::<Lowered<Value>>()?
    } else {
        Value::from(tool_result_text(part))
    };
    Ok(fields([
        ("type", Some(json!("tool_result"))),
        ("tool_use_id", string(part, "id")),
        ("content", Some(content)),
        ("is_error", (kind(result) == "error").then(|| json!(true))),
        ("cache_control", breakpoints.control(part)),
    ]))
}

fn messages(request: &Value, breakpoints: &mut Breakpoints) -> Lowered<Vec<Value>> {
    let source = list(request, "messages");
    let mut messages: Vec<Value> = Vec::new();
    for (index, message) in source.iter().enumerate() {
        let parts = list(message, "content");
        let (role, content) = match role(message) {
            "system" => {
                if splits_tool_results(&source[..index]) {
                    return Err(format!(
                        "{ROUTE} system updates cannot split a local tool call from its tool result"
                    ));
                }
                if native_update(request, source, index) {
                    require(ROUTE, message, &["text"])?;
                    let parts = parts.iter().map(|part| breakpoints.text(part));
                    ("system", parts.collect())
                } else {
                    let mut block =
                        json!({ "type": "text", "text": system_update(ROUTE, message)? });
                    if let Some(control) = parts.last().and_then(|part| breakpoints.control(part)) {
                        block["cache_control"] = control;
                    }
                    if let Some(previous) =
                        messages.last_mut().filter(|last| last["role"] == "user")
                    {
                        if let Value::Array(content) = &mut previous["content"] {
                            content.push(block);
                        }
                        continue;
                    }
                    ("user", vec![block])
                }
            }
            "user" => {
                let parts = parts.iter().map(|part| match kind(part) {
                    "text" => Ok(breakpoints.text(part)),
                    "media" => Ok(image(&media_part(ROUTE, part, IMAGES)?)),
                    _ => Err(unsupported(ROUTE, "user", &["text", "media"])),
                });
                ("user", parts.collect::<Lowered<_>>()?)
            }
            "assistant" => {
                let parts = parts.iter().map(|part| assistant_part(part, breakpoints));
                ("assistant", parts.collect::<Lowered<_>>()?)
            }
            _ => {
                let parts = parts.iter().map(|part| match kind(part) {
                    "tool-result" => tool_result(part, breakpoints),
                    _ => Err(unsupported(ROUTE, "tool", &["tool-result"])),
                });
                ("user", parts.collect::<Lowered<_>>()?)
            }
        };
        messages.push(json!({ "role": role, "content": content }));
    }
    Ok(messages)
}

fn thinking(request: &Value) -> Lowered<Option<Value>> {
    let thinking = &request["providerOptions"]["anthropic"]["thinking"];
    if kind(thinking) != "enabled" {
        return Ok(None);
    }
    let budget = [&thinking["budgetTokens"], &thinking["budget_tokens"]]
        .into_iter()
        .find(|budget| budget.is_number())
        .ok_or("Anthropic thinking provider option requires budgetTokens")?;
    Ok(Some(json!({ "type": "enabled", "budget_tokens": budget })))
}

pub fn body(request: &Value) -> Lowered<(Value, usize)> {
    let choice = tool_choice(ROUTE, request)?;
    let mut breakpoints = Breakpoints {
        remaining: 4,
        dropped: 0,
    };
    let model = &request["model"];
    let tools = list(request, "tools");
    let tools = (!tools.is_empty() && !matches!(choice, Some(Choice::None))).then(|| {
        let tools = tools.iter().map(|tool| {
            fields([
                ("name", string(tool, "name")),
                ("description", string(tool, "description")),
                (
                    "input_schema",
                    Some(schema::compatible(
                        &tool["inputSchema"],
                        text(model, "toolSchema"),
                    )),
                ),
                ("cache_control", breakpoints.control(tool)),
            ])
        });
        tools.collect::<Value>()
    });
    let system = list(request, "system");
    let system = (!system.is_empty()).then(|| {
        system
            .iter()
            .map(|part| breakpoints.text(part))
            .collect::<Value>()
    });
    let messages = messages(request, &mut breakpoints)?;
    let limit = model.get("outputLimit").cloned();
    let body = fields([
        ("model", string(model, "id")),
        ("system", system),
        ("messages", Some(Value::Array(messages))),
        ("tools", tools),
        (
            "tool_choice",
            match choice {
                Some(Choice::Auto) => Some(json!({ "type": "auto" })),
                Some(Choice::Required) => Some(json!({ "type": "any" })),
                Some(Choice::Tool(name)) => Some(json!({ "type": "tool", "name": name })),
                Some(Choice::None) | None => None,
            },
        ),
        ("stream", Some(json!(true))),
        (
            "max_tokens",
            setting(request, "generation", "maxTokens")
                .or(limit)
                .or(Some(json!(4096))),
        ),
        ("temperature", setting(request, "generation", "temperature")),
        ("top_p", setting(request, "generation", "topP")),
        ("top_k", setting(request, "generation", "topK")),
        ("stop_sequences", setting(request, "generation", "stop")),
        ("thinking", thinking(request)?),
    ]);
    Ok((body, breakpoints.dropped))
}
