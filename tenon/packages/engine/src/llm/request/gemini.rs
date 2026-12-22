use serde_json::{json, Value};

use super::*;

const ROUTE: &str = "Gemini";
const MEDIA: &[&str] = &[
    "image/png",
    "image/jpeg",
    "image/gif",
    "image/webp",
    "video/mp4",
    "video/webm",
    "video/quicktime",
    "audio/wav",
    "audio/mp3",
    "audio/aiff",
    "audio/aac",
    "audio/ogg",
    "audio/flac",
];

fn inline(media: &Media) -> Value {
    json!({ "inlineData": { "mimeType": media.mime, "data": media.base64 } })
}

fn signature(part: &Value) -> Option<Value> {
    text(&part["providerMetadata"]["google"], "thoughtSignature").map(Value::from)
}

fn user_part(part: &Value) -> Lowered<Value> {
    match kind(part) {
        "text" => Ok(json!({ "text": part["text"] })),
        "media" => Ok(inline(&media_part(ROUTE, part, MEDIA)?)),
        _ => Err(unsupported(ROUTE, "user", &["text", "media"])),
    }
}

fn model_part(part: &Value) -> Lowered<Value> {
    Ok(match kind(part) {
        "text" => json!({ "text": part["text"] }),
        "reasoning" => fields([
            ("text", string(part, "text")),
            ("thought", Some(json!(true))),
            ("thoughtSignature", signature(part)),
        ]),
        "tool-call" => fields([
            (
                "functionCall",
                Some(json!({ "name": part["name"], "args": part["input"] })),
            ),
            ("thoughtSignature", signature(part)),
        ]),
        _ => {
            let types = ["text", "reasoning", "tool-call"];
            return Err(unsupported(ROUTE, "assistant", &types));
        }
    })
}

fn tool_parts(part: &Value, parts: &mut Vec<Value>) -> Lowered<()> {
    if kind(part) != "tool-result" {
        return Err(unsupported(ROUTE, "tool", &["tool-result"]));
    }
    let result = &part["result"];
    let (items, content) = if kind(result) == "content" {
        let items = list(result, "value");
        let texts: Vec<&str> = items
            .iter()
            .filter(|item| kind(item) == "text")
            .filter_map(|item| text(item, "text"))
            .collect();
        (items, texts.join("\n"))
    } else {
        (&[][..], tool_result_text(part))
    };
    parts.push(json!({
        "functionResponse": {
            "name": part["name"],
            "response": { "name": part["name"], "content": content },
        },
    }));
    for item in items.iter().filter(|item| kind(item) != "text") {
        parts.push(inline(&tool_file(ROUTE, item, MEDIA)?));
    }
    Ok(())
}

fn contents(request: &Value) -> Lowered<Vec<Value>> {
    let mut contents: Vec<Value> = Vec::new();
    for message in list(request, "messages") {
        let source = list(message, "content");
        let (role, parts) = match role(message) {
            "system" => {
                let update = json!({ "text": system_update(ROUTE, message)? });
                let previous = contents.last_mut().filter(|last| last["role"] == "user");
                if let Some(Value::Array(parts)) = previous.map(|previous| &mut previous["parts"]) {
                    parts.push(update);
                    continue;
                }
                ("user", vec![update])
            }
            "user" => (
                "user",
                source.iter().map(user_part).collect::<Lowered<_>>()?,
            ),
            "assistant" => (
                "model",
                source.iter().map(model_part).collect::<Lowered<_>>()?,
            ),
            _ => {
                let mut parts = Vec::new();
                for part in source {
                    tool_parts(part, &mut parts)?;
                }
                ("user", parts)
            }
        };
        contents.push(json!({ "role": role, "parts": parts }));
    }
    Ok(contents)
}

fn some_fields(value: Value) -> Option<Value> {
    value
        .as_object()
        .is_some_and(|map| !map.is_empty())
        .then_some(value)
}

pub fn body(request: &Value) -> Lowered<Value> {
    let contents = contents(request)?;
    let source = list(request, "tools");
    let declared = !source.is_empty() && request["toolChoice"]["type"] != "none";
    let choice = match declared {
        true => tool_choice(ROUTE, request)?,
        false => None,
    };
    let tools = declared.then(|| {
        let target = text(&request["model"], "toolSchema");
        let tools = source.iter().map(|tool| {
            fields([
                ("name", string(tool, "name")),
                ("description", string(tool, "description")),
                (
                    "parameters",
                    schema::gemini_compatible(&tool["inputSchema"], target),
                ),
            ])
        });
        json!([{ "functionDeclarations": tools.collect::<Value>() }])
    });
    let config = choice.map(|choice| match choice {
        Choice::Auto => json!({ "mode": "AUTO" }),
        Choice::None => json!({ "mode": "NONE" }),
        Choice::Required => json!({ "mode": "ANY" }),
        Choice::Tool(name) => json!({ "mode": "ANY", "allowedFunctionNames": [name] }),
    });
    let thinking = &request["providerOptions"]["gemini"]["thinkingConfig"];
    let generation = |name: &str| setting(request, "generation", name);
    let generation = fields([
        ("maxOutputTokens", generation("maxTokens")),
        ("temperature", generation("temperature")),
        ("topP", generation("topP")),
        ("topK", generation("topK")),
        ("stopSequences", generation("stop")),
        (
            "thinkingConfig",
            some_fields(fields([
                (
                    "thinkingBudget",
                    Some(thinking["thinkingBudget"].clone()).filter(Value::is_number),
                ),
                (
                    "includeThoughts",
                    Some(thinking["includeThoughts"].clone()).filter(Value::is_boolean),
                ),
            ])),
        ),
    ]);
    let system = list(request, "system");
    Ok(fields([
        ("contents", Some(contents.into())),
        (
            "systemInstruction",
            (!system.is_empty()).then(|| json!({ "parts": [{ "text": joined(system, "\n") }] })),
        ),
        ("tools", tools),
        (
            "toolConfig",
            config.map(|config| json!({ "functionCallingConfig": config })),
        ),
        ("generationConfig", some_fields(generation)),
    ]))
}
