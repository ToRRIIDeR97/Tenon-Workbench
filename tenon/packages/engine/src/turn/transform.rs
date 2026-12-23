use serde_json::{json, Map, Value};

use super::messages::options_of;
use super::model::Interleaved;
use super::{has_any, merged, truthy, Fields, Model};
use crate::json::js_trim;

fn text<'a>(value: &'a Value, name: &str) -> &'a str {
    value[name].as_str().unwrap_or_default()
}

pub fn sdk_key(npm: &str) -> Option<&'static str> {
    Some(match npm {
        "@ai-sdk/github-copilot" => "copilot",
        "@ai-sdk/azure" => "azure",
        "@ai-sdk/openai" | "@ai-sdk/amazon-bedrock/mantle" => "openai",
        "@ai-sdk/amazon-bedrock" => "bedrock",
        "@ai-sdk/anthropic" | "@ai-sdk/google-vertex/anthropic" => "anthropic",
        "@ai-sdk/google-vertex" => "vertex",
        "@ai-sdk/google" => "google",
        "@ai-sdk/alibaba" => "alibaba",
        "@ai-sdk/cerebras" => "cerebras",
        "@ai-sdk/cohere" => "cohere",
        "@ai-sdk/deepinfra" => "deepinfra",
        "@ai-sdk/groq" => "groq",
        "@ai-sdk/mistral" => "mistral",
        "@ai-sdk/perplexity" => "perplexity",
        "@ai-sdk/togetherai" => "togetherai",
        "@ai-sdk/vercel" => "vercel",
        "@ai-sdk/xai" => "xai",
        "venice-ai-sdk-provider" => "venice",
        "@ai-sdk/gateway" => "gateway",
        "@openrouter/ai-sdk-provider" => "openrouter",
        "merge-gateway-ai-sdk-provider" => "mergeGateway",
        "ai-gateway-provider" => "openaiCompatible",
        _ => return None,
    })
}

fn content(message: &mut Value) -> Option<&mut Vec<Value>> {
    message.get_mut("content")?.as_array_mut()
}

fn unsupported(message: &mut Value, model: &Model) {
    if message["role"] != "user" {
        return;
    }
    let takes = &model.capabilities.input;
    for part in content(message).into_iter().flatten() {
        if part["type"] != "file" {
            continue;
        }
        let mime = text(part, "mediaType");
        let (kind, supported) = match mime.split_once('/') {
            Some(("image", _)) => ("image", takes.image),
            Some(("audio", _)) => ("audio", takes.audio),
            Some(("video", _)) => ("video", takes.video),
            _ if mime == "application/pdf" => ("pdf", takes.pdf),
            _ => continue,
        };
        if supported {
            continue;
        }
        let name = match text(part, "filename") {
            "" => kind.to_owned(),
            name => format!("\"{name}\""),
        };
        let said = format!(
            "ERROR: Cannot read {name} (this model does not support {kind} input). Inform the user."
        );
        *part = json!({ "type": "text", "text": said });
    }
}

fn without_empty(messages: &mut Vec<Value>, provider: &str) {
    messages.retain_mut(|message| {
        if message["content"] == "" {
            return false;
        }
        let Some(parts) = content(message) else {
            return true;
        };
        parts.retain(|part| match text(part, "type") {
            "text" => !text(part, "text").is_empty(),
            "reasoning" => {
                let options = options_of(part, provider);
                let kept = |name: &str| {
                    options.is_some_and(|options| options.get(name).is_some_and(|it| !it.is_null()))
                };
                !js_trim(text(part, "text")).is_empty() || kept("signature") || kept("redactedData")
            }
            _ => true,
        });
        !parts.is_empty()
    });
}

fn rename_calls(message: &mut Value, scrub: fn(&str) -> String) {
    let assistant = message["role"] == "assistant";
    if !assistant && message["role"] != "tool" {
        return;
    }
    for part in content(message).into_iter().flatten() {
        let kind = text(part, "type");
        if kind == "tool-result" || assistant && kind == "tool-call" {
            part["toolCallId"] = scrub(text(part, "toolCallId")).into();
        }
    }
}

fn claude_id(id: &str) -> String {
    let mut out = String::with_capacity(id.len());
    for c in id.chars() {
        if c.is_ascii_alphanumeric() || c == '_' || c == '-' {
            out.push(c);
        } else {
            out.extend(std::iter::repeat_n('_', c.len_utf16()));
        }
    }
    out
}

fn mistral_id(id: &str) -> String {
    let plain = id.chars().filter(char::is_ascii_alphanumeric).take(9);
    format!("{:0<9}", plain.collect::<String>())
}

fn normalize(mut messages: Vec<Value>, model: &Model) -> Vec<Value> {
    match model.api.npm.as_str() {
        "@ai-sdk/anthropic" => without_empty(&mut messages, "anthropic"),
        "@ai-sdk/amazon-bedrock" => without_empty(&mut messages, "bedrock"),
        _ => {}
    }
    if model.api.id.contains("claude") {
        for message in &mut messages {
            rename_calls(message, claude_id);
        }
    }

    let id = model.api.id.to_lowercase();
    let mistral = ["mistral", "devstral", "codestral", "pixtral", "mixtral"];
    if model.provider_id == "mistral" || has_any(&id, &mistral) {
        let mut out: Vec<Value> = Vec::with_capacity(messages.len());
        for mut message in messages {
            rename_calls(&mut message, mistral_id);
            let after_tool = out.last().is_some_and(|last| last["role"] == "tool");
            if after_tool && message["role"] == "user" {
                let done = json!([{ "type": "text", "text": "Done." }]);
                out.push(json!({ "role": "assistant", "content": done }));
            }
            out.push(message);
        }
        return out;
    }

    let assistants = |messages: &mut Vec<Value>, change: &dyn Fn(&mut Value)| {
        let all = messages.iter_mut();
        all.filter(|message| message["role"] == "assistant")
            .for_each(change);
    };
    if id.contains("deepseek") {
        assistants(&mut messages, &|message| {
            if let Value::String(said) = &message["content"] {
                let said = said.clone();
                message["content"] = match said.is_empty() {
                    true => json!([]),
                    false => json!([{ "type": "text", "text": said }]),
                };
            }
            let Some(parts) = content(message) else {
                return;
            };
            if !parts.iter().any(|part| part["type"] == "reasoning") {
                parts.push(json!({ "type": "reasoning", "text": "" }));
            }
        });
    }

    if let Interleaved::Field { field } = &model.capabilities.interleaved {
        if !field.is_empty() && model.api.npm != "@openrouter/ai-sdk-provider" {
            assistants(&mut messages, &|message| {
                let Some(parts) = content(message) else {
                    return;
                };
                let mut reasoning = String::new();
                parts.retain(|part| {
                    let thought = part["type"] == "reasoning";
                    if thought {
                        reasoning.push_str(text(part, "text"));
                    }
                    !thought
                });
                message["providerOptions"]["openaiCompatible"][field] = reasoning.into();
            });
        }
    }
    messages
}

fn add_cache_marks(messages: &mut [Value], model: &Model) {
    let marks = json!({
        "anthropic": { "cacheControl": { "type": "ephemeral" } },
        "openrouter": { "cacheControl": { "type": "ephemeral" } },
        "bedrock": { "cachePoint": { "type": "default" } },
        "openaiCompatible": { "cache_control": { "type": "ephemeral" } },
        "copilot": { "copilot_cache_control": { "type": "ephemeral" } },
        "alibaba": { "cacheControl": { "type": "ephemeral" } },
    });
    let marks = marks.as_object().expect("marks are an object");
    let (system, rest): (Vec<usize>, Vec<usize>) =
        (0..messages.len()).partition(|&at| messages[at]["role"] == "system");
    let last = rest.iter().rev().take(2);
    let on_message = model.provider_id == "anthropic"
        || model.provider_id.contains("bedrock")
        || model.api.npm == "@ai-sdk/amazon-bedrock";
    for &at in system.iter().take(2).chain(last) {
        let message = &mut messages[at];
        let has_parts = message["content"]
            .as_array()
            .is_some_and(|parts| !parts.is_empty());
        let target = if has_parts && !on_message {
            let parts = content(message).expect("content has parts");
            parts.last_mut().expect("content has parts")
        } else {
            message
        };
        let empty = Map::new();
        let current = target["providerOptions"].as_object().unwrap_or(&empty);
        target["providerOptions"] = Value::Object(merged(current, marks));
    }
}

fn each_options(messages: &mut [Value], change: impl Fn(&mut Fields)) {
    let change = |holder: &mut Value| {
        if let Some(options) = holder.get_mut("providerOptions") {
            options.as_object_mut().into_iter().for_each(&change);
        }
    };
    for message in messages {
        change(message);
        content(message).into_iter().flatten().for_each(change);
    }
}

pub fn messages(mut messages: Vec<Value>, model: &Model, options: &Fields) -> Vec<Value> {
    for message in &mut messages {
        unsupported(message, model);
    }
    let mut messages = normalize(messages, model);
    let caches_itself = options.contains_key("cacheControl")
        && model.npm_is(&["@ai-sdk/anthropic", "@ai-sdk/google-vertex/anthropic"]);
    let claude = ["anthropic", "google-vertex-anthropic"].contains(&model.provider_id.as_str())
        || has_any(&model.api.id, &["anthropic", "claude"])
        || has_any(&model.id, &["anthropic", "claude"])
        || model.npm_is(&["@ai-sdk/anthropic", "@ai-sdk/alibaba"]);
    if claude && model.api.npm != "@ai-sdk/gateway" && !caches_itself {
        add_cache_marks(&mut messages, model);
    }

    let Some(key) = sdk_key(&model.api.npm) else {
        return messages;
    };
    let provider = model.provider_id.as_str();
    if key != provider {
        each_options(&mut messages, |options| {
            if let Some(found) = options.get(provider).cloned() {
                options.insert(key.to_owned(), found);
                options.shift_remove(provider);
            }
        });
    }
    let forgets = [
        "@ai-sdk/openai",
        "@ai-sdk/azure",
        "@ai-sdk/amazon-bedrock/mantle",
        "@ai-sdk/github-copilot",
    ];
    if options.get("store") != Some(&Value::Bool(true)) && model.npm_is(&forgets) {
        each_options(&mut messages, |options| {
            if let Some(Value::Object(own)) = options.get_mut(key) {
                own.shift_remove("itemId");
            }
        });
    }
    messages
}

pub fn provider_options(model: &Model, options: &Fields) -> Fields {
    let npm = model.api.npm.as_str();
    let gated = [
        "@ai-sdk/openai",
        "@ai-sdk/azure",
        "@ai-sdk/amazon-bedrock/mantle",
    ];
    let asks = options.contains_key("reasoningEffort") || options.contains_key("reasoningSummary");
    let mut options = options.clone();
    if gated.contains(&npm) && (model.capabilities.reasoning || asks) {
        options.insert("forceReasoning".to_owned(), true.into());
    }
    let mut out = Map::new();
    if npm == "@ai-sdk/gateway" {
        let slug = model.api.id.split_once('/').map(|(slug, _)| slug);
        let slug = slug.filter(|slug| !slug.is_empty());
        let gateway = options.shift_remove("gateway");
        if let Some(gateway) = &gateway {
            out.insert("gateway".to_owned(), gateway.clone());
        }
        if options.is_empty() {
            return out;
        }
        match (slug, gateway) {
            (Some("amazon"), _) => out.insert("bedrock".to_owned(), options.into()),
            (Some(slug), _) => out.insert(slug.to_owned(), options.into()),
            (None, Some(Value::Object(mut gateway))) => {
                gateway.extend(options);
                out.insert("gateway".to_owned(), gateway.into())
            }
            _ => out.insert("gateway".to_owned(), options.into()),
        };
        return out;
    }
    if npm == "@ai-sdk/azure" {
        out.insert("openai".to_owned(), options.clone().into());
        out.insert("azure".to_owned(), options.into());
        return out;
    }
    let splits = model.npm_is(&[
        "@ai-sdk/openai-compatible",
        "@ai-sdk/openai",
        "@ai-sdk/anthropic",
    ]);
    let provider = model.provider_id.as_str();
    let key = sdk_key(npm).unwrap_or(match splits {
        true => provider.split('.').next().unwrap_or_default(),
        false => provider,
    });
    out.insert(key.to_owned(), options.into());
    out
}

pub fn uses_completions(model: &Model, provider: &Fields, options: &Fields) -> bool {
    let asks = |fields: &Fields| fields.get("useCompletionUrls").is_some_and(truthy);
    model.api.npm == "@ai-sdk/azure" && (asks(provider) || asks(&model.options) || asks(options))
}
