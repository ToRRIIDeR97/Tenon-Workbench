use serde_json::{json, Map, Value};

use super::{text, Lowered, Protocol};

const OWNED: &[&str] = &[
    "content",
    "contents",
    "frequencyPenalty",
    "frequency_penalty",
    "generationConfig",
    "inferenceConfig",
    "input",
    "maxTokens",
    "max_tokens",
    "messages",
    "model",
    "presencePenalty",
    "presence_penalty",
    "responseFormat",
    "response_format",
    "seed",
    "stop",
    "stopSequences",
    "stop_sequences",
    "stream",
    "streamOptions",
    "stream_options",
    "system",
    "systemInstruction",
    "system_instruction",
    "temperature",
    "thinking",
    "toolChoice",
    "toolConfig",
    "tool_choice",
    "tool_config",
    "tools",
    "topK",
    "topP",
    "top_k",
    "top_p",
];

fn merge(target: &mut Map<String, Value>, overlay: &Map<String, Value>) {
    for (key, value) in overlay {
        if let (Some(Value::Object(current)), Value::Object(value)) = (target.get_mut(key), value) {
            if current.is_empty() && value.is_empty() {
                target.shift_remove(key);
            } else {
                merge(current, value);
            }
        } else {
            target.insert(key.clone(), value.clone());
        }
    }
}

pub fn openai_defaults(model: &str, text_verbosity: bool) -> Value {
    let model = model.to_lowercase();
    let mut openai = json!({ "store": false });
    let plain = !model.contains("gpt-5-chat") && !model.contains("gpt-5-pro");
    if model.contains("gpt-5") && plain {
        openai["reasoningEffort"] = json!("medium");
        openai["reasoningSummary"] = json!("auto");
        openai["include"] = json!(["reasoning.encrypted_content"]);
        let numbered = model.contains("gpt-5.");
        if text_verbosity && numbered && !model.contains("codex") && !model.contains("-chat") {
            openai["textVerbosity"] = json!("low");
        }
    }
    json!({ "providerOptions": { "openai": openai } })
}

pub fn resolve(protocol: Protocol, request: &mut Value, defaults: &[&Value]) {
    let built_in = match protocol {
        Protocol::OpenAiResponses => json!({ "providerOptions": { "openai": { "store": false } } }),
        _ => Value::Null,
    };
    let layers: Vec<Value> = [&built_in]
        .into_iter()
        .chain(defaults.iter().copied())
        .chain([&*request])
        .cloned()
        .collect();
    let group = |name: &'static str| {
        layers
            .iter()
            .filter_map(move |layer| layer[name].as_object())
    };
    let mut generation = Map::new();
    let mut options = Map::new();
    let mut http = Map::new();
    for layer in group("generation") {
        generation.extend(layer.clone());
    }
    for (provider, found) in group("providerOptions").flatten() {
        let (Some(found), current) = (found.as_object(), options.entry(provider)) else {
            continue;
        };
        if let Value::Object(current) = current.or_insert_with(|| json!({})) {
            merge(current, found);
        }
    }
    for layer in group("http") {
        for (name, found) in layer {
            let current = http.entry(name).or_insert_with(|| json!({}));
            match (current, found) {
                (Value::Object(current), Value::Object(found)) if name == "body" => {
                    merge(current, found);
                }
                (Value::Object(current), Value::Object(found)) => current.extend(found.clone()),
                _ => {}
            }
        }
    }
    for (name, value) in [
        ("generation", generation),
        ("providerOptions", options),
        ("http", http),
    ] {
        if !value.is_empty() {
            request[name] = Value::Object(value);
        }
    }
}

pub fn apply(body: &mut Value, request: &Value) -> Lowered<()> {
    let (Some(overlay), Some(body)) = (request["http"]["body"].as_object(), body.as_object_mut())
    else {
        return Ok(());
    };
    let mut keys: Vec<&str> = overlay.keys().map(String::as_str).collect();
    keys.retain(|key| OWNED.contains(key));
    if !keys.is_empty() {
        return Err(format!(
            "http.body cannot overlay protocol-owned field(s): {}",
            keys.join(", ")
        ));
    }
    merge(body, overlay);
    Ok(())
}

pub fn openrouter(body: &mut Value, request: &Value) {
    let options = &request["providerOptions"]["openrouter"];
    let usage = match &options["usage"] {
        Value::Bool(true) => Some(json!({ "include": true })),
        usage => Some(usage.clone()).filter(Value::is_object),
    };
    if let Some(usage) = usage {
        body["usage"] = usage;
    }
    if options["reasoning"].is_object() {
        body["reasoning"] = options["reasoning"].clone();
    }
    if let Some(key) = text(options, "promptCacheKey") {
        body["prompt_cache_key"] = json!(key);
    }
}
