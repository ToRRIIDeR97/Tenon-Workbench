use serde_json::{json, Map, Value};

use crate::turn::merged;

fn object<const N: usize>(fields: [(&str, Value); N]) -> Value {
    let present = fields.into_iter().filter(|(_, value)| !value.is_null());
    let present = present.map(|(name, value)| (name.to_owned(), value));
    Value::Object(present.collect::<Map<_, _>>())
}

pub fn is_url(data: &str) -> bool {
    let scheme = data.split_once(':').map(|(scheme, _)| scheme);
    scheme.is_some_and(|scheme| {
        scheme.starts_with(|first: char| first.is_ascii_alphabetic())
            && scheme
                .chars()
                .all(|c| c.is_ascii_alphanumeric() || matches!(c, '+' | '-' | '.'))
    })
}

fn file(part: &Value) -> Result<Value, String> {
    let data = part["data"].as_str().unwrap_or_default();
    let is_data = data
        .get(..5)
        .is_some_and(|start| start.eq_ignore_ascii_case("data:"));
    let (media, data) = if is_data {
        let mut pieces = data.split(',');
        let header = pieces.next().unwrap_or_default();
        let Some(content) = pieces.next() else {
            return Err(format!("Invalid data URL format in content {data}"));
        };
        let media = header.split(';').next().unwrap_or_default();
        let media = media.split(':').nth(1).unwrap_or_default();
        (Value::from(media), content)
    } else {
        (part["mediaType"].clone(), data)
    };
    if media.is_null() {
        return Err("Media type is missing for file part".to_owned());
    }
    Ok(object([
        ("type", "file".into()),
        ("mediaType", media),
        ("filename", part["filename"].clone()),
        ("data", data.into()),
        ("providerOptions", part["providerOptions"].clone()),
    ]))
}

fn output(output: &mut Value) {
    if output["type"] != "content" {
        return;
    }
    for item in output["value"].as_array_mut().into_iter().flatten() {
        if item["type"] == "media" {
            let image = item["mediaType"]
                .as_str()
                .is_some_and(|media| media.starts_with("image/"));
            *item = json!({
                "type": if image { "image-data" } else { "file-data" },
                "data": item["data"],
                "mediaType": item["mediaType"],
            });
        }
    }
}

fn content(role: &str, content: Value) -> Result<Vec<Value>, String> {
    let parts = match content {
        Value::String(text) => return Ok(vec![json!({ "type": "text", "text": text })]),
        Value::Array(parts) => parts,
        _ => Vec::new(),
    };
    let mut kept = Vec::with_capacity(parts.len());
    for mut part in parts {
        let empty = part["type"] == "text" && part["text"] == "";
        if empty && (role == "user" || part["providerOptions"].is_null()) {
            continue;
        }
        if part["type"] == "file" {
            part = file(&part)?;
        }
        if part["type"] == "tool-result" {
            output(&mut part["output"]);
        }
        kept.push(part);
    }
    Ok(kept)
}

fn missing(ids: &[String]) -> Result<(), String> {
    let (is, s) = match ids.len() {
        0 => return Ok(()),
        1 => (" is", ""),
        _ => ("s are", "s"),
    };
    let ids = ids.join(", ");
    Err(format!("Tool result{is} missing for tool call{s} {ids}."))
}

fn append(before: &mut Value, mut message: Value) {
    let options = before["providerOptions"].take();
    let added = message["content"].take();
    if let Some(parts) = before["content"].as_array_mut() {
        if let (Some(last), Some(options)) = (parts.last_mut(), options.as_object()) {
            let own = last["providerOptions"].as_object().cloned();
            last["providerOptions"] = merged(options, &own.unwrap_or_default()).into();
        }
        parts.extend(added.as_array().into_iter().flatten().cloned());
    }
    before["providerOptions"] = message["providerOptions"].take();
}

pub fn convert(messages: Vec<Value>) -> Result<Vec<Value>, String> {
    let mut prompt: Vec<Value> = Vec::with_capacity(messages.len());
    for mut message in messages {
        let role = message["role"].as_str().unwrap_or_default().to_owned();
        if role != "system" {
            message["content"] = content(&role, message["content"].take())?.into();
        }
        match prompt.last_mut() {
            Some(before) if role == "tool" && before["role"] == "tool" => append(before, message),
            _ => prompt.push(message),
        }
    }
    let mut waiting: Vec<String> = Vec::new();
    for message in &prompt {
        if message["role"] == "user" || message["role"] == "system" {
            missing(&waiting)?;
            continue;
        }
        for part in message["content"].as_array().into_iter().flatten() {
            let id = part["toolCallId"].as_str().unwrap_or_default();
            match part["type"].as_str() {
                Some("tool-result") if message["role"] == "tool" => {
                    waiting.retain(|known| known != id);
                }
                Some("tool-call")
                    if message["role"] == "assistant"
                        && part["providerExecuted"] != true
                        && !waiting.iter().any(|known| known == id) =>
                {
                    waiting.push(id.to_owned());
                }
                _ => {}
            }
        }
    }
    missing(&waiting)?;
    prompt.retain(|message| {
        let empty = message["content"].as_array().is_some_and(Vec::is_empty);
        message["role"] != "tool" || !empty
    });
    Ok(prompt)
}
