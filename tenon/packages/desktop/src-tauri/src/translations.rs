use serde_json::{Map, Value};
use std::sync::{OnceLock, RwLock};

const ENGLISH: &str = include_str!(concat!(env!("CARGO_MANIFEST_DIR"), "/gen/native-en.json"));
const LOCALES: &[&str] = &["en"];
const MAX_PAYLOAD_BYTES: usize = 64 * 1024;

struct Bundle {
    locale: String,
    messages: Map<String, Value>,
}

fn english() -> &'static Map<String, Value> {
    static MESSAGES: OnceLock<Map<String, Value>> = OnceLock::new();
    MESSAGES.get_or_init(|| serde_json::from_str(ENGLISH).expect("generated English native strings are valid JSON"))
}

fn bundle() -> &'static RwLock<Bundle> {
    static BUNDLE: OnceLock<RwLock<Bundle>> = OnceLock::new();
    BUNDLE.get_or_init(|| RwLock::new(Bundle { locale: "en".into(), messages: english().clone() }))
}

pub fn parse_bundle(value: &Value) -> Option<(String, Map<String, Value>)> {
    let object = value.as_object()?;
    if serde_json::to_vec(value).ok()?.len() > MAX_PAYLOAD_BYTES {
        return None;
    }
    let locale = object.get("locale")?.as_str()?;
    if !LOCALES.contains(&locale) {
        return None;
    }
    let messages = object.get("messages")?.as_object()?;
    let keys = english();
    if messages.len() != keys.len() || !keys.keys().all(|key| messages.get(key).is_some_and(Value::is_string)) {
        return None;
    }
    Some((locale.to_string(), messages.clone()))
}

pub fn set(locale: String, messages: Map<String, Value>) -> bool {
    let mut current = bundle().write().expect("translation lock");
    if current.locale == locale && current.messages == messages {
        return false;
    }
    *current = Bundle { locale, messages };
    true
}

pub fn t(key: &str) -> String {
    tp(key, &[])
}

pub fn tp(key: &str, params: &[(&str, String)]) -> String {
    let message = bundle()
        .read()
        .expect("translation lock")
        .messages
        .get(key)
        .and_then(Value::as_str)
        .map(str::to_string)
        .unwrap_or_else(|| key.to_string());
    format_message(&message, params)
}

pub fn format_message(message: &str, params: &[(&str, String)]) -> String {
    let mut out = String::with_capacity(message.len());
    let mut rest = message;
    while let Some(start) = rest.find("{{") {
        out.push_str(&rest[..start]);
        let after = &rest[start + 2..];
        match after.find("}}") {
            Some(end) if !after[..end].contains(['{', '}']) => {
                let name = &after[..end];
                match params.iter().find(|(key, _)| *key == name) {
                    Some((_, value)) => out.push_str(value),
                    None => out.push_str(&rest[start..start + 2 + end + 2]),
                }
                rest = &after[end + 2..];
            }
            _ => {
                out.push_str("{{");
                rest = after;
            }
        }
    }
    out.push_str(rest);
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn formats_placeholders_and_keeps_unknown_ones() {
        assert_eq!(format_message("Open {{host}}?", &[("host", "a.b".into())]), "Open a.b?");
        assert_eq!(format_message("{{missing}} x", &[]), "{{missing}} x");
    }

    #[test]
    fn rejects_bundles_with_missing_or_extra_keys() {
        let mut messages = english().clone();
        let full = serde_json::json!({ "locale": "en", "messages": messages.clone() });
        assert!(parse_bundle(&full).is_some());
        messages.insert("extra".into(), Value::from("x"));
        assert!(parse_bundle(&serde_json::json!({ "locale": "en", "messages": messages })).is_none());
        assert!(parse_bundle(&serde_json::json!({ "locale": "xx", "messages": english().clone() })).is_none());
    }
}
