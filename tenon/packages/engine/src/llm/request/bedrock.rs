use serde_json::{json, Value};

use super::cache::Breakpoints;
use super::*;

const ROUTE: &str = "Bedrock Converse";
const IMAGE_FORMATS: &[&str] = &[
    "image/png",
    "image/jpeg",
    "image/jpg",
    "image/gif",
    "image/webp",
];
const DOCUMENT_FORMATS: &[(&str, &str)] = &[
    ("application/pdf", "pdf"),
    ("text/csv", "csv"),
    ("application/msword", "doc"),
    (
        "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
        "docx",
    ),
    ("application/vnd.ms-excel", "xls"),
    (
        "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
        "xlsx",
    ),
    ("text/html", "html"),
    ("text/plain", "txt"),
    ("text/markdown", "md"),
];

fn lower_media(mime: &str, data: &str, name: Option<&str>) -> Lowered<Value> {
    let lower = mime.to_lowercase();
    if IMAGE_FORMATS.contains(&lower.as_str()) {
        let format = match &lower["image/".len()..] {
            "jpg" => "jpeg",
            format => format,
        };
        let media = media(ROUTE, mime, data, IMAGE_FORMATS)?;
        return Ok(json!({ "image": { "format": format, "source": { "bytes": media.base64 } } }));
    }
    if lower.starts_with("image/") {
        return Err(format!("{ROUTE} does not support image media type {mime}"));
    }
    let Some((known, format)) = DOCUMENT_FORMATS.iter().find(|(known, _)| *known == lower) else {
        return Err(format!("{ROUTE} does not support media type {mime}"));
    };
    let media = media(ROUTE, mime, data, &[known])?;
    let name = name.map_or_else(|| format!("document.{format}"), str::to_owned);
    Ok(json!({
        "document": { "format": format, "name": name, "source": { "bytes": media.base64 } },
    }))
}

fn cache_point(breakpoints: &mut Breakpoints, item: &Value) -> Option<Value> {
    let hour = breakpoints.take(item)?;
    let point = fields([
        ("type", Some(json!("default"))),
        ("ttl", hour.then(|| json!("1h"))),
    ]);
    Some(json!({ "cachePoint": point }))
}

fn cached_text(breakpoints: &mut Breakpoints, part: &Value, blocks: &mut Vec<Value>) {
    blocks.push(json!({ "text": part["text"] }));
    blocks.extend(cache_point(breakpoints, part));
}

fn tool_result(part: &Value) -> Lowered<Value> {
    let result = &part["result"];
    let content = match kind(result) {
        "text" | "error" => json!([{ "text": tool_result_text(part) }]),
        "json" => json!([fields([("json", result.get("value").cloned())])]),
        _ => {
            let items = list(result, "value").iter().map(|item| {
                if kind(item) == "text" {
                    return Ok(json!({ "text": item["text"] }));
                }
                let block = lower_media(
                    text(item, "mime").unwrap_or_default(),
                    text(item, "uri").unwrap_or_default(),
                    None,
                )?;
                match block.get("image") {
                    Some(_) => Ok(block),
                    None => Err(format!("{ROUTE} only supports image media in tool results")),
                }
            });
            items.collect::<Lowered<Value>>()?
        }
    };
    let status = if kind(result) == "error" {
        "error"
    } else {
        "success"
    };
    Ok(json!({
        "toolResult": { "toolUseId": part["id"], "content": content, "status": status },
    }))
}

fn assistant(message: &Value, breakpoints: &mut Breakpoints) -> Lowered<Vec<Value>> {
    require(ROUTE, message, &["text", "reasoning", "tool-call"])?;
    let mut blocks = Vec::new();
    for part in list(message, "content") {
        match kind(part) {
            "text" => cached_text(breakpoints, part, &mut blocks),
            "reasoning" => {
                let signature = text(part, "encrypted")
                    .or_else(|| text(&part["providerMetadata"]["bedrock"], "signature"));
                let reasoning = fields([
                    ("text", string(part, "text")),
                    ("signature", signature.map(Value::from)),
                ]);
                blocks.push(json!({ "reasoningContent": { "reasoningText": reasoning } }));
            }
            _ => blocks.push(json!({
                "toolUse": {
                    "toolUseId": part["id"],
                    "name": part["name"],
                    "input": part["input"],
                },
            })),
        }
    }
    Ok(blocks)
}

fn messages(request: &Value, breakpoints: &mut Breakpoints) -> Lowered<Vec<Value>> {
    let mut messages: Vec<Value> = Vec::new();
    for message in list(request, "messages") {
        let parts = list(message, "content");
        let mut blocks = Vec::new();
        match role(message) {
            "system" => {
                blocks.push(json!({ "text": system_update(ROUTE, message)? }));
                blocks.extend(parts.last().and_then(|part| cache_point(breakpoints, part)));
                let previous = messages.last_mut().filter(|last| last["role"] == "user");
                if let Some(Value::Array(content)) =
                    previous.map(|previous| &mut previous["content"])
                {
                    content.append(&mut blocks);
                    continue;
                }
            }
            "user" => {
                for part in parts {
                    match kind(part) {
                        "text" => cached_text(breakpoints, part, &mut blocks),
                        "media" => blocks.push(lower_media(
                            text(part, "mediaType").unwrap_or_default(),
                            text(part, "data").unwrap_or_default(),
                            text(part, "filename"),
                        )?),
                        _ => return Err(unsupported(ROUTE, "user", &["text", "media"])),
                    }
                }
            }
            "assistant" => {
                let content = assistant(message, breakpoints)?;
                messages.push(json!({ "role": "assistant", "content": content }));
                continue;
            }
            _ => {
                for part in parts {
                    if kind(part) != "tool-result" {
                        return Err(unsupported(ROUTE, "tool", &["tool-result"]));
                    }
                    blocks.push(tool_result(part)?);
                    blocks.extend(cache_point(breakpoints, part));
                }
            }
        }
        messages.push(json!({ "role": "user", "content": blocks }));
    }
    Ok(messages)
}

pub fn body(request: &Value) -> Lowered<(Value, usize)> {
    let choice = tool_choice(ROUTE, request)?;
    let mut breakpoints = Breakpoints::default();
    let source = list(request, "tools");
    let tools = (!source.is_empty() && !matches!(choice, Some(Choice::None))).then(|| {
        let target = text(&request["model"], "toolSchema");
        let mut tools = Vec::new();
        for tool in source {
            let schema = schema::compatible(&tool["inputSchema"], target);
            tools.push(json!({
                "toolSpec": {
                    "name": tool["name"],
                    "description": tool["description"],
                    "inputSchema": { "json": schema },
                },
            }));
            tools.extend(cache_point(&mut breakpoints, tool));
        }
        let choice = match choice {
            Some(Choice::Auto) => Some(json!({ "auto": {} })),
            Some(Choice::Required) => Some(json!({ "any": {} })),
            Some(Choice::Tool(name)) => Some(json!({ "tool": { "name": name } })),
            Some(Choice::None) | None => None,
        };
        fields([("tools", Some(tools.into())), ("toolChoice", choice)])
    });
    let source = list(request, "system");
    let mut system = Vec::new();
    for part in source {
        cached_text(&mut breakpoints, part, &mut system);
    }
    let messages = messages(request, &mut breakpoints)?;
    let generation = |name: &str| setting(request, "generation", name);
    let stop = generation("stop");
    let limits = ["maxTokens", "temperature", "topP"].map(generation);
    let configured = limits.iter().any(Option::is_some)
        || stop
            .as_ref()
            .and_then(Value::as_array)
            .is_some_and(|stop| !stop.is_empty());
    let [max_tokens, temperature, top_p] = limits;
    let config = fields([
        ("maxTokens", max_tokens),
        ("temperature", temperature),
        ("topP", top_p),
        ("stopSequences", stop),
    ]);
    let body = fields([
        ("modelId", string(&request["model"], "id")),
        ("messages", Some(messages.into())),
        ("system", (!source.is_empty()).then_some(system.into())),
        ("inferenceConfig", configured.then_some(config)),
        ("toolConfig", tools),
        (
            "additionalModelRequestFields",
            generation("topK").map(|top_k| json!({ "top_k": top_k })),
        ),
    ]);
    Ok((body, breakpoints.dropped))
}
