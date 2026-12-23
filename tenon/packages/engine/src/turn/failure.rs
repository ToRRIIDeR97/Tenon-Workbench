use serde_json::{json, Value};

use super::truthy;
use crate::json::{js_trim, stringify};
use crate::llm::is_context_overflow;

pub enum Problem<'a> {
    Aborted(&'a str),
    MissingKey(&'a str),
    ConnectionReset { syscall: &'a str, message: &'a str },
    Decompression { aborted: bool, message: &'a str },
    HeaderTimeout(u64),
    BrokenStream(&'a str),
    Call(Call<'a>),
    Event(&'a Value),
    Other(&'a str),
}

pub struct Call<'a> {
    pub message: &'a str,
    pub url: &'a str,
    pub status: Option<u16>,
    pub headers: Option<&'a Value>,
    pub body: Option<&'a str>,
    pub retryable: bool,
}

fn status_text(status: u16) -> Option<&'static str> {
    Some(match status {
        100 => "Continue",
        101 => "Switching Protocols",
        102 => "Processing",
        103 => "Early Hints",
        200 => "OK",
        201 => "Created",
        202 => "Accepted",
        203 => "Non-Authoritative Information",
        204 => "No Content",
        205 => "Reset Content",
        206 => "Partial Content",
        207 => "Multi-Status",
        208 => "Already Reported",
        226 => "IM Used",
        300 => "Multiple Choices",
        301 => "Moved Permanently",
        302 => "Found",
        303 => "See Other",
        304 => "Not Modified",
        305 => "Use Proxy",
        307 => "Temporary Redirect",
        308 => "Permanent Redirect",
        400 => "Bad Request",
        401 => "Unauthorized",
        402 => "Payment Required",
        403 => "Forbidden",
        404 => "Not Found",
        405 => "Method Not Allowed",
        406 => "Not Acceptable",
        407 => "Proxy Authentication Required",
        408 => "Request Timeout",
        409 => "Conflict",
        410 => "Gone",
        411 => "Length Required",
        412 => "Precondition Failed",
        413 => "Payload Too Large",
        414 => "URI Too Long",
        415 => "Unsupported Media Type",
        416 => "Range Not Satisfiable",
        417 => "Expectation Failed",
        418 => "I'm a Teapot",
        421 => "Misdirected Request",
        422 => "Unprocessable Entity",
        423 => "Locked",
        424 => "Failed Dependency",
        425 => "Too Early",
        426 => "Upgrade Required",
        428 => "Precondition Required",
        429 => "Too Many Requests",
        431 => "Request Header Fields Too Large",
        451 => "Unavailable For Legal Reasons",
        500 => "Internal Server Error",
        501 => "Not Implemented",
        502 => "Bad Gateway",
        503 => "Service Unavailable",
        504 => "Gateway Timeout",
        505 => "HTTP Version Not Supported",
        506 => "Variant Also Negotiates",
        507 => "Insufficient Storage",
        508 => "Loop Detected",
        509 => "Bandwidth Limit Exceeded",
        510 => "Not Extended",
        511 => "Network Authentication Required",
        _ => return None,
    })
}

fn named(name: &str, data: Value) -> Value {
    json!({ "name": name, "data": data })
}

fn overflow(message: &str, body: Option<&str>) -> Value {
    let mut data = json!({ "message": message });
    if let Some(body) = body {
        data["responseBody"] = body.into();
    }
    named("ContextOverflowError", data)
}

fn retryable(message: &str, metadata: Value) -> Value {
    let data = json!({ "message": message, "isRetryable": true, "metadata": metadata });
    named("APIError", data)
}

fn object(text: &str) -> Option<Value> {
    let value: Option<Value> = serde_json::from_str(text).ok();
    value.filter(|value| value.is_object() || value.is_array())
}

fn is_page(body: &str) -> bool {
    let start = body.trim_start().as_bytes();
    let starts = |tag: &str| {
        let head = start.get(..tag.len());
        head.is_some_and(|head| head.eq_ignore_ascii_case(tag.as_bytes()))
    };
    starts("<!doctype") || starts("<html")
}

fn call_message(call: &Call) -> String {
    let body = call.body.filter(|body| !body.is_empty());
    let known = call.status.and_then(status_text);
    if call.message.is_empty() {
        return body.or(known).unwrap_or("Unknown error").to_owned();
    }
    let message = call.message.to_owned();
    let specific = call.status.is_some_and(|status| status != 0) && known != Some(call.message);
    let Some(body) = body.filter(|_| !specific) else {
        return message;
    };
    if let Ok(parsed) = serde_json::from_str::<Value>(body) {
        let detail = [&parsed["message"], &parsed["error"]];
        let detail = detail.into_iter().find(|detail| truthy(detail));
        if let Some(detail) = detail.and_then(Value::as_str) {
            return format!("{message}: {detail}");
        }
    }
    if !is_page(body) {
        return format!("{message}: {body}");
    }
    match call.status {
        Some(401) => "Unauthorized: request was blocked by a gateway or proxy. Your authentication token may be missing or expired — try running `tenon auth login <your provider URL>` to re-authenticate.".to_owned(),
        Some(403) => "Forbidden: request was blocked by a gateway or proxy. You may not have permission to access this resource — check your account and provider settings.".to_owned(),
        _ => message,
    }
}

fn from_call(provider: &str, call: &Call) -> Value {
    let message = call_message(call);
    let message = js_trim(&message);
    let body = call.body.and_then(object).unwrap_or_default();
    let too_long = body["error"]["code"] == "context_length_exceeded";
    if is_context_overflow(message) || call.status == Some(413) || too_long {
        return overflow(message, call.body);
    }
    let missing = provider.starts_with("openai") && call.status == Some(404);
    let mut data = json!({ "message": message });
    if let Some(status) = call.status {
        data["statusCode"] = status.into();
    }
    data["isRetryable"] = (missing || call.retryable).into();
    if let Some(headers) = call.headers {
        data["responseHeaders"] = headers.clone();
    }
    if let Some(body) = call.body {
        data["responseBody"] = body.into();
    }
    if !call.url.is_empty() {
        data["metadata"] = json!({ "url": call.url });
    }
    named("APIError", data)
}

fn from_event(event: &Value) -> Option<Value> {
    let raw = match event {
        Value::String(text) => object(text)?,
        Value::Object(_) | Value::Array(_) => event.clone(),
        _ => return None,
    };
    let body = raw["message"].as_str().and_then(object).unwrap_or(raw);
    if body["type"] != "error" {
        return None;
    }
    let text = stringify(&body);
    let error = &body["error"];
    let said = |fallback: &str| error["message"].as_str().unwrap_or(fallback).to_owned();
    let (message, retryable) = match error["code"].as_str() {
        Some("context_length_exceeded") => {
            return Some(overflow("Input exceeds context window of this model", Some(&text)));
        }
        Some("insufficient_quota") => {
            ("Quota exceeded. Check your plan and billing details.".to_owned(), false)
        }
        Some("usage_not_included") => (
            "To use Codex with your ChatGPT plan, upgrade to Plus: https://chatgpt.com/explore/plus."
                .to_owned(),
            false,
        ),
        Some("invalid_prompt") => (said("Invalid prompt."), false),
        _ => (said("Server error."), true),
    };
    let data = json!({ "message": message, "isRetryable": retryable, "responseBody": text });
    Some(named("APIError", data))
}

pub fn stored(provider: &str, problem: &Problem) -> Value {
    let unknown = |message: &str| named("UnknownError", json!({ "message": message }));
    let aborted = |message: &str| named("MessageAbortedError", json!({ "message": message }));
    match problem {
        Problem::Aborted(message) => aborted(message),
        Problem::MissingKey(message) => {
            let data = json!({ "providerID": provider, "message": message });
            named("ProviderAuthError", data)
        }
        Problem::ConnectionReset { syscall, message } => retryable(
            "Connection reset by server",
            json!({ "code": "ECONNRESET", "syscall": syscall, "message": message }),
        ),
        Problem::Decompression {
            aborted: true,
            message,
        } => aborted(message),
        Problem::Decompression { message, .. } => retryable(
            "Response decompression failed",
            json!({ "code": "ZlibError", "message": message }),
        ),
        Problem::HeaderTimeout(ms) => retryable(
            &format!("Provider response headers timed out after {ms}ms"),
            json!({ "code": "ProviderHeaderTimeoutError", "timeoutMs": ms.to_string() }),
        ),
        Problem::BrokenStream(message) => {
            retryable(message, json!({ "code": "ProviderResponseStreamError" }))
        }
        Problem::Call(call) => from_call(provider, call),
        Problem::Event(event) => from_event(event).unwrap_or_else(|| unknown(&stringify(event))),
        Problem::Other(message) => unknown(message),
    }
}
