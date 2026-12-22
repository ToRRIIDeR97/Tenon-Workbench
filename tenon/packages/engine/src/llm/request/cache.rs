use serde_json::{json, Value};

use super::{kind, role, text};

pub struct Breakpoints {
    remaining: usize,
    pub dropped: usize,
}

impl Default for Breakpoints {
    fn default() -> Breakpoints {
        Breakpoints {
            remaining: 4,
            dropped: 0,
        }
    }
}

impl Breakpoints {
    pub fn take(&mut self, item: &Value) -> Option<bool> {
        let cache = &item["cache"];
        if !matches!(text(cache, "type"), Some("ephemeral" | "persistent")) {
            return None;
        }
        if self.remaining == 0 {
            self.dropped += 1;
            return None;
        }
        self.remaining -= 1;
        let ttl = cache["ttlSeconds"].as_f64();
        Some(ttl.is_some_and(|ttl| ttl >= 3600.0))
    }
}

fn has_hint(item: &Value) -> bool {
    item.get("cache").is_some_and(|cache| !cache.is_null())
}

fn mark_last(request: &mut Value, group: &str, hint: &Value) {
    let last = request[group]
        .as_array_mut()
        .and_then(|list| list.last_mut());
    if let Some(item) = last.filter(|item| !has_hint(item)) {
        item["cache"] = hint.clone();
    }
}

fn mark_message(message: &mut Value, hint: &Value) {
    let Some(content) = message["content"].as_array_mut() else {
        return;
    };
    let last_text = content.iter().rposition(|part| kind(part) == "text");
    let Some(index) = last_text.or(content.len().checked_sub(1)) else {
        return;
    };
    if !has_hint(&content[index]) {
        content[index]["cache"] = hint.clone();
    }
}

pub fn mark(request: &Value) -> Option<Value> {
    if !matches!(
        text(&request["model"], "route"),
        Some("anthropic-messages" | "bedrock-converse")
    ) {
        return None;
    }
    let auto = json!({ "tools": true, "system": true, "messages": "latest-user-message" });
    let policy = match request.get("cache") {
        None | Some(Value::Null) => &auto,
        Some(Value::String(name)) if name == "auto" => &auto,
        Some(Value::String(_)) => return None,
        Some(policy) => policy,
    };
    let mut hint = json!({ "type": "ephemeral" });
    if let Some(ttl) = policy.get("ttlSeconds") {
        hint["ttlSeconds"] = ttl.clone();
    }
    let mut request = request.clone();
    if policy["tools"] == true {
        mark_last(&mut request, "tools", &hint);
    }
    if policy["system"] == true {
        mark_last(&mut request, "system", &hint);
    }
    let messages = request["messages"].as_array_mut()?;
    let last_of = |messages: &[Value], wanted: &str| {
        messages.iter().rposition(|message| role(message) == wanted)
    };
    let chosen = match &policy["messages"] {
        Value::String(name) => {
            let wanted = if name == "latest-assistant" {
                "assistant"
            } else {
                "user"
            };
            last_of(messages, wanted).map(|index| index..index + 1)
        }
        strategy => strategy["tail"].as_f64().map(|tail| {
            let start = (messages.len() as f64 - tail).clamp(0.0, messages.len() as f64);
            start as usize..messages.len()
        }),
    };
    if let Some(range) = chosen {
        for message in &mut messages[range] {
            mark_message(message, &hint);
        }
    }
    Some(request)
}
