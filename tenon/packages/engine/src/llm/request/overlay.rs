use serde_json::{json, Map, Value};

use super::{text, Lowered};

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
            merge(current, value);
            if current.is_empty() {
                target.shift_remove(key);
            }
        } else {
            target.insert(key.clone(), value.clone());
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
