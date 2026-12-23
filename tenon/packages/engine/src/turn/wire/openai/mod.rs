pub mod chat;
pub mod responses;

use serde_json::{json, Value};

use super::{read, Broken};
use crate::json::stringify;
use crate::sessions::{accept, maybe, need, Shape};
use crate::turn::Fields;

const TEXT: Shape = Shape::Text;
const NUMBER: Shape = Shape::Number;
const BOOL: Shape = Shape::Bool;
static ANY: Shape = Shape::Any;
static TEXT_REF: Shape = Shape::Text;
static NUMBER_REF: Shape = Shape::Number;
static BOOL_REF: Shape = Shape::Bool;
const TEXT_OR_NULL: Shape = Shape::Nullable(&TEXT_REF);
const NUMBER_OR_NULL: Shape = Shape::Nullable(&NUMBER_REF);
const BOOL_OR_NULL: Shape = Shape::Nullable(&BOOL_REF);
const TIERS: Shape = Shape::One(&["auto", "flex", "priority", "fast", "ultrafast", "default"]);
const VERBOSITY: Shape = Shape::One(&["low", "medium", "high"]);
const RETENTION: Shape = Shape::One(&["in_memory", "24h"]);
const SYSTEM_MODE: Shape = Shape::One(&["system", "developer", "remove"]);
const CACHE_MODE: Shape = Shape::One(&["implicit", "explicit"]);

static LOGPROB: Shape = Shape::Object(&[
    need("token", TEXT),
    need("logprob", NUMBER),
    need(
        "top_logprobs",
        Shape::List(&Shape::Object(&[
            need("token", TEXT),
            need("logprob", NUMBER),
        ])),
    ),
]);
static LOGPROBS: Shape = Shape::List(&LOGPROB);

static CODE: Shape = Shape::First(&[Shape::Text, Shape::Number]);
static ERROR: Shape = Shape::Object(&[need(
    "error",
    Shape::Object(&[
        need("message", TEXT),
        maybe("type", TEXT_OR_NULL),
        maybe("param", Shape::Any),
        maybe("code", Shape::Nullable(&CODE)),
    ]),
)]);

pub fn refusal(body: Value) -> Option<String> {
    let error = accept(body, &ERROR)?;
    error["error"]["message"].as_str().map(str::to_owned)
}

#[derive(Debug, Default, PartialEq)]
struct Traits {
    reasons: bool,
    flex: bool,
    priority: bool,
    newest: bool,
    accepts_no_effort: bool,
    samples_without_effort: bool,
}

fn number(text: &str) -> Option<(u64, &str)> {
    let digits = text.bytes().take_while(u8::is_ascii_digit).count();
    let (number, rest) = text.split_at(digits);
    Some((number.parse().ok()?, rest))
}

fn traits(id: &str) -> Traits {
    let series = id.strip_prefix('o').and_then(number);
    let series = series.filter(|(_, rest)| rest.is_empty() || rest.starts_with('-'));
    let series = series.map(|(version, _)| version);
    let gpt = id.strip_prefix("gpt-").and_then(number);
    let gpt = gpt.and_then(|(major, rest)| {
        let (minor, rest) = match rest.strip_prefix('.') {
            Some(rest) => number(rest).map(|(minor, rest)| (Some(minor), rest))?,
            None => (None, rest),
        };
        let variant = rest.strip_prefix('-').filter(|variant| !variant.is_empty());
        (rest.is_empty() || variant.is_some()).then_some((
            major,
            minor,
            variant.unwrap_or_default(),
        ))
    });
    let (major, minor, variant) = gpt.unwrap_or((0, None, ""));
    let modern = major >= 5 && !(minor.is_none() && variant.starts_with("chat"));
    let newest = major >= 6;
    Traits {
        reasons: series.is_some() || modern,
        flex: series >= Some(3) || modern,
        priority: series >= Some(3)
            || id.starts_with("gpt-4")
            || modern && !variant.starts_with("nano"),
        newest,
        accepts_no_effort: matches!(id, "gpt-6-sol" | "gpt-6-luna" | "gpt-6.1-terra"),
        samples_without_effort: major == 5 && minor >= Some(1),
    }
}

impl Traits {
    fn effort<'a>(&self, settings: &'a Value) -> Option<&'a Value> {
        let effort = settings.get("reasoningEffort")?;
        let known = match effort.as_str() {
            Some("low" | "medium" | "high" | "xhigh" | "max") | None => true,
            Some("none") => self.accepts_no_effort,
            _ => false,
        };
        (!self.newest || known).then_some(effort)
    }

    fn tier(&self, settings: &Value) -> Option<Value> {
        let tier = settings.get("serviceTier")?;
        let served = match tier.as_str() {
            Some("flex") => self.flex,
            Some("priority" | "fast") => self.priority,
            _ => true,
        };
        served.then(|| tier.clone())
    }

    fn samples(&self, settings: &Value) -> bool {
        settings["reasoningEffort"] == "none" && self.samples_without_effort
    }
}

fn settings(options: &Fields, key: &str, shape: &Shape) -> Result<Option<Value>, String> {
    let Some(given) = options.get(key).filter(|given| !given.is_null()) else {
        return Ok(None);
    };
    let valid = accept(given.clone(), shape);
    let valid = valid.ok_or_else(|| format!("invalid {key} provider options"))?;
    Ok(Some(valid))
}

fn system_role(settings: &Value, reasons: bool) -> Option<&str> {
    let normal = if reasons { "developer" } else { "system" };
    let role = settings["systemMessageMode"].as_str().unwrap_or(normal);
    Some(role).filter(|role| *role != "remove")
}

fn parts(message: &Value) -> impl Iterator<Item = &Value> {
    message["content"].as_array().into_iter().flatten()
}

fn arguments(input: &Value) -> String {
    match input.as_str() {
        Some(text) if read(text).is_ok() => text.to_owned(),
        _ => stringify(input),
    }
}

struct Fault {
    message: String,
    kind: Option<String>,
    code: Option<Value>,
}

impl Fault {
    fn read(frame: &Value) -> Option<Fault> {
        let code = |error: &Value| {
            let code = error.get("code");
            let code = code.filter(|code| code.is_string() || code.is_number());
            code.cloned()
        };
        if frame["type"] == "response.failed" {
            let error = &frame["response"]["error"];
            return Some(Fault {
                message: error["message"].as_str()?.to_owned(),
                kind: Some("response.failed".to_owned()),
                code: code(error),
            });
        }
        let inner = frame.get("error").filter(|error| error.is_object());
        let error = inner.unwrap_or(frame);
        let message = error["message"].as_str()?.to_owned();
        let kind = error["type"].as_str().map(str::to_owned);
        let sure = inner.is_some()
            || kind.is_some()
            || error.get("code").is_some()
            || error.get("param").is_some();
        sure.then(|| Fault {
            message,
            kind,
            code: code(error),
        })
    }

    fn status(&self) -> u16 {
        let code = self.code.as_ref();
        let number = match code {
            Some(Value::String(code)) if code.len() == 3 => {
                let digits = code.bytes().all(|byte| byte.is_ascii_digit());
                digits.then(|| code.parse().ok()).flatten()
            }
            Some(code) => code.as_f64(),
            None => None,
        };
        let number = number.filter(|code| code.fract() == 0.0 && (400.0..=599.0).contains(code));
        if let Some(status) = number {
            return status as u16;
        }
        let code = code.map(|code| match code {
            Value::String(code) => code.clone(),
            code => stringify(code),
        });
        let words = [code.as_deref(), self.kind.as_deref()];
        let words: Vec<_> = words.into_iter().flatten().collect();
        let words = words.join(" ").to_lowercase();
        let known: [(&[&str], u16); 7] = [
            (&["insufficient_quota", "rate_limit"], 429),
            (&["authentication"], 401),
            (&["permission"], 403),
            (&["not_found"], 404),
            (&["invalid", "bad_request", "context_length"], 400),
            (&["overload"], 503),
            (&["timeout"], 504),
        ];
        let found = known
            .iter()
            .find(|(names, _)| names.iter().any(|name| words.contains(name)));
        found.map_or(500, |(_, status)| *status)
    }

    fn retryable(&self) -> bool {
        let spent = "insufficient_quota";
        let status = self.status();
        !self.code.as_ref().is_some_and(|code| code == spent)
            && self.kind.as_deref() != Some(spent)
            && (matches!(status, 408 | 409 | 429) || status >= 500)
    }
}

fn refused(frame: &Value) -> Broken {
    let fault = Fault::read(frame);
    let fault = fault.unwrap_or_else(|| Fault {
        message: "OpenAI stream failed before any output was generated".to_owned(),
        kind: None,
        code: None,
    });
    Broken::Refused {
        status: Some(fault.status()),
        body: stringify(frame),
        retryable: fault.retryable(),
        message: fault.message,
    }
}

fn failed(frame: Value) -> Broken {
    let Some(fault) = Fault::read(&frame) else {
        return Broken::Event(frame);
    };
    let mut error = json!({ "message": fault.message });
    if let Some(kind) = &fault.kind {
        error["type"] = kind.as_str().into();
    }
    if let Some(code) = &fault.code {
        error["code"] = code.clone();
    }
    error["statusCode"] = fault.status().into();
    error["isRetryable"] = fault.retryable().into();
    error["data"] = frame;
    Broken::Event(error)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn model_names_decide_what_is_sent() {
        let seen = |id: &str| {
            let is = traits(id);
            [is.reasons, is.flex, is.priority, is.newest]
        };
        assert_eq!(seen("o1-mini"), [true, false, false, false]);
        assert_eq!(seen("o3"), [true, true, true, false]);
        assert_eq!(seen("o3x"), [false; 4]);
        assert_eq!(seen("gpt-4o"), [false, false, true, false]);
        assert_eq!(seen("gpt-5"), [true, true, true, false]);
        assert_eq!(seen("gpt-5-nano"), [true, true, false, false]);
        assert_eq!(seen("gpt-5-chat-latest"), [false; 4]);
        assert_eq!(seen("gpt-5.2-chat"), [true, true, true, false]);
        assert_eq!(seen("gpt-5.x"), [false; 4]);
        assert_eq!(seen("gpt-6.1"), [true, true, true, true]);
        let bare = |id: &str| {
            (
                traits(id).samples_without_effort,
                traits(id).accepts_no_effort,
            )
        };
        assert_eq!(bare("gpt-5"), (false, false));
        assert_eq!(bare("gpt-5.1"), (true, false));
        assert_eq!(bare("gpt-6-sol"), (false, true));
    }

    #[test]
    fn stream_errors_get_a_status() {
        let status = |code: Value| {
            let fault = Fault::read(&json!({ "message": "m", "type": "error", "code": code }));
            let fault = fault.unwrap();
            (fault.status(), fault.retryable())
        };
        assert_eq!(status("insufficient_quota".into()), (429, false));
        assert_eq!(status("rate_limit_exceeded".into()), (429, true));
        assert_eq!(status("409".into()), (409, true));
        assert_eq!(status(503.into()), (503, true));
        assert_eq!(status(200.into()), (500, true));
        assert_eq!(status("context_length_exceeded".into()), (400, false));
        assert_eq!(status("server_overloaded".into()), (503, true));
        assert_eq!(status("authentication_error".into()), (401, false));
        assert_eq!(status("permission_denied".into()), (403, false));
        assert_eq!(status("model_not_found".into()), (404, false));
        assert_eq!(status("timeout".into()), (504, true));
        assert_eq!(status(Value::Null), (500, true));
    }
}
