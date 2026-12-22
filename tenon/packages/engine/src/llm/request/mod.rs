mod anthropic;
mod bedrock;
mod cache;
mod gemini;
mod openai_chat;
mod openai_responses;
mod overlay;

pub use overlay::{openai_defaults, resolve};
mod schema;
#[cfg(test)]
mod tests;

use serde_json::{Map, Value};

use super::{filled, text, Protocol};
use crate::json::js_number;
use crate::sessions::write_value;

pub struct Body {
    pub text: String,
    pub dropped_cache_breakpoints: usize,
}

type Lowered<T> = Result<T, String>;

pub fn body(protocol: Protocol, request: &Value) -> Lowered<Body> {
    let marked = cache::mark(request);
    let request = marked.as_ref().unwrap_or(request);
    let (mut body, dropped_cache_breakpoints) = match protocol {
        Protocol::AnthropicMessages => anthropic::body(request)?,
        Protocol::BedrockConverse => bedrock::body(request)?,
        Protocol::Gemini => (gemini::body(request)?, 0),
        Protocol::OpenAiChat | Protocol::OpenRouterChat => (openai_chat::body(request)?, 0),
        Protocol::OpenAiResponses => (openai_responses::body(request)?, 0),
    };
    if protocol == Protocol::OpenRouterChat {
        overlay::openrouter(&mut body, request);
    }
    overlay::apply(&mut body, request)?;
    Ok(Body {
        text: encode_json(&body),
        dropped_cache_breakpoints,
    })
}

fn encode_json(value: &Value) -> String {
    let mut out = Vec::new();
    write_value(&mut out, value);
    String::from_utf8(out).unwrap_or_default()
}

fn fields<const N: usize>(entries: [(&str, Option<Value>); N]) -> Value {
    let present = entries
        .into_iter()
        .filter_map(|(name, value)| Some((name.to_owned(), value?)));
    Value::Object(present.collect::<Map<_, _>>())
}

fn list<'a>(value: &'a Value, name: &str) -> &'a [Value] {
    value[name].as_array().map_or(&[], Vec::as_slice)
}

fn setting(request: &Value, group: &str, name: &str) -> Option<Value> {
    request.get(group)?.get(name).cloned()
}

fn kind(part: &Value) -> &str {
    text(part, "type").unwrap_or_default()
}

fn role(message: &Value) -> &str {
    text(message, "role").unwrap_or_default()
}

fn string(value: &Value, name: &str) -> Option<Value> {
    value.get(name).cloned()
}

fn executed(part: &Value) -> bool {
    part["providerExecuted"] == true
}

fn joined(parts: &[Value], separator: &str) -> String {
    let texts: Vec<&str> = parts.iter().filter_map(|part| text(part, "text")).collect();
    texts.join(separator)
}

fn unsupported(route: &str, role: &str, types: &[&str]) -> String {
    let types = match types {
        [first, second] => format!("{first} and {second}"),
        [rest @ .., last] if !rest.is_empty() => format!("{}, and {last}", rest.join(", ")),
        _ => types.concat(),
    };
    format!("{route} {role} messages only support {types} content for now")
}

fn require(route: &str, message: &Value, types: &[&str]) -> Lowered<()> {
    let allowed = |part: &Value| types.contains(&kind(part));
    if list(message, "content").iter().all(allowed) {
        return Ok(());
    }
    Err(unsupported(route, role(message), types))
}

fn system_update(route: &str, message: &Value) -> Lowered<String> {
    require(route, message, &["text"])?;
    let text = joined(list(message, "content"), "\n")
        .replace('&', "&amp;")
        .replace('<', "&lt;")
        .replace('>', "&gt;");
    Ok(format!("<system-update>\n{text}\n</system-update>"))
}

enum Choice<'a> {
    Auto,
    None,
    Required,
    Tool(&'a str),
}

fn tool_choice<'a>(route: &str, request: &'a Value) -> Lowered<Option<Choice<'a>>> {
    let choice = &request["toolChoice"];
    Ok(match text(choice, "type") {
        None => None,
        Some("auto") => Some(Choice::Auto),
        Some("none") => Some(Choice::None),
        Some("required") => Some(Choice::Required),
        Some(_) => match filled(choice, "name") {
            Some(name) => Some(Choice::Tool(name)),
            None => return Err(format!("{route} tool choice requires a tool name")),
        },
    })
}

fn js_string(value: Option<&Value>) -> String {
    match value {
        None => "undefined".to_owned(),
        Some(Value::Null) => "null".to_owned(),
        Some(Value::Bool(flag)) => flag.to_string(),
        Some(Value::Number(number)) => js_number(number.as_f64().unwrap_or(f64::NAN)),
        Some(Value::String(text)) => text.clone(),
        Some(Value::Object(_)) => "[object Object]".to_owned(),
        Some(Value::Array(items)) => {
            let shown = items.iter().map(|item| match item {
                Value::Null => String::new(),
                item => js_string(Some(item)),
            });
            shown.collect::<Vec<_>>().join(",")
        }
    }
}

fn tool_result_text(part: &Value) -> String {
    let result = &part["result"];
    let value = result.get("value");
    match (kind(result), value) {
        ("text", _) => js_string(value),
        ("error", value) if !value.is_some_and(|value| value.is_object() || value.is_array()) => {
            js_string(value)
        }
        (_, Some(value)) => encode_json(value),
        (_, None) => js_string(None),
    }
}

const IMAGES: &[&str] = &["image/png", "image/jpeg", "image/gif", "image/webp"];
const MAX_ENCODED: usize = 28 * 1024 * 1024;
const MAX_DECODED: usize = 20 * 1024 * 1024;

struct Media<'a> {
    mime: String,
    base64: &'a str,
}

impl Media<'_> {
    fn data_url(&self) -> String {
        format!("data:{};base64,{}", self.mime, self.base64)
    }
}

fn base64_body(data: &str) -> (&str, usize) {
    let body = data
        .strip_suffix("==")
        .or_else(|| data.strip_suffix('='))
        .unwrap_or(data);
    (body, data.len() - body.len())
}

fn base64_digits(data: &str) -> bool {
    data.bytes()
        .all(|byte| byte.is_ascii_alphanumeric() || byte == b'+' || byte == b'/')
}

fn canonical(data: &str) -> bool {
    let (body, padding) = base64_body(data);
    if data.is_empty() || !data.len().is_multiple_of(4) || !base64_digits(body) {
        return false;
    }
    let last = |allowed: &str| {
        body.chars()
            .last()
            .is_some_and(|last| allowed.contains(last))
    };
    match padding {
        1 => last("AEIMQUYcgkosw048"),
        2 => last("AQgw"),
        _ => true,
    }
}

fn media<'a>(route: &str, mime: &str, data: &'a str, supported: &[&str]) -> Lowered<Media<'a>> {
    let lower = mime.to_lowercase();
    if !supported.contains(&lower.as_str()) {
        return Err(format!("{route} does not support media type {mime}"));
    }
    let base64 = match data.strip_prefix("data:") {
        None => data,
        Some(rest) => {
            let (named, base64) = rest
                .split_once(";base64,")
                .filter(|(named, base64)| {
                    !named.is_empty()
                        && !named.contains([';', ','])
                        && base64_digits(base64_body(base64).0)
                })
                .ok_or_else(|| format!("{route} media data URL must contain valid base64"))?;
            if named.to_lowercase() != lower {
                return Err(format!(
                    "{route} media type {mime} does not match data URL type {named}"
                ));
            }
            base64
        }
    };
    if base64.len() > MAX_ENCODED {
        return Err(format!(
            "{route} media exceeds the {MAX_ENCODED} byte encoded limit"
        ));
    }
    if !canonical(base64) {
        return Err(format!("{route} media must contain valid base64"));
    }
    if base64.len() / 4 * 3 - base64_body(base64).1 > MAX_DECODED {
        return Err(format!(
            "{route} media exceeds the {MAX_DECODED} byte decoded limit"
        ));
    }
    Ok(Media {
        mime: lower,
        base64,
    })
}

fn media_part<'a>(route: &str, part: &'a Value, supported: &[&str]) -> Lowered<Media<'a>> {
    let mime = text(part, "mediaType").unwrap_or_default();
    media(
        route,
        mime,
        text(part, "data").unwrap_or_default(),
        supported,
    )
}

fn tool_file<'a>(route: &str, item: &'a Value, supported: &[&str]) -> Lowered<Media<'a>> {
    let mime = text(item, "mime").unwrap_or_default();
    media(
        route,
        mime,
        text(item, "uri").unwrap_or_default(),
        supported,
    )
}
