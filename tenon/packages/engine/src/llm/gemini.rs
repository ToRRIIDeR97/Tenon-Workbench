use serde_json::{json, Value};

use super::lifecycle::Lifecycle;
use super::usage::number;
use super::*;
use crate::sessions::{maybe, need};

static PART: Shape = Shape::First(&[
    Shape::Object(&[
        need("text", TEXT),
        maybe("thought", Shape::Bool),
        maybe("thoughtSignature", TEXT),
    ]),
    Shape::Object(&[need(
        "inlineData",
        Shape::Object(&[need("mimeType", TEXT), need("data", TEXT)]),
    )]),
    Shape::Object(&[
        need(
            "functionCall",
            Shape::Object(&[need("name", TEXT), need("args", Shape::Any)]),
        ),
        maybe("thoughtSignature", TEXT),
    ]),
    Shape::Object(&[need(
        "functionResponse",
        Shape::Object(&[need("name", TEXT), need("response", Shape::Any)]),
    )]),
]);
static CANDIDATE: Shape = Shape::Object(&[
    maybe(
        "content",
        Shape::Object(&[
            need("role", Shape::One(&["user", "model"])),
            need("parts", Shape::List(&PART)),
        ]),
    ),
    maybe("finishReason", TEXT),
]);
pub static EVENT: Shape = Shape::Object(&[
    maybe("candidates", Shape::List(&CANDIDATE)),
    maybe(
        "usageMetadata",
        Shape::Object(&[
            maybe("cachedContentTokenCount", NUMBER),
            maybe("thoughtsTokenCount", NUMBER),
            maybe("promptTokenCount", NUMBER),
            maybe("candidatesTokenCount", NUMBER),
            maybe("totalTokenCount", NUMBER),
        ]),
    ),
]);

#[derive(Default)]
pub struct State {
    finish_reason: Option<String>,
    calls: u32,
    usage: Option<Usage>,
    lifecycle: Lifecycle,
    signature: Option<String>,
}

fn finish_reason(reason: Option<&str>, called: bool) -> FinishReason {
    match reason {
        Some("STOP") if called => FinishReason::ToolCalls,
        Some("STOP") => FinishReason::Stop,
        Some("MAX_TOKENS") => FinishReason::Length,
        Some(
            "IMAGE_SAFETY" | "RECITATION" | "SAFETY" | "BLOCKLIST" | "PROHIBITED_CONTENT" | "SPII",
        ) => FinishReason::ContentFilter,
        Some("MALFORMED_FUNCTION_CALL") => FinishReason::Error,
        _ => FinishReason::Unknown,
    }
}

fn signed(signature: Option<&str>) -> Option<Value> {
    signature.map(|signature| metadata("google", json!({ "thoughtSignature": signature })))
}

impl State {
    pub fn step(&mut self, event: &Value, events: &mut Vec<Event>) {
        if let Some(usage) = event.get("usageMetadata") {
            let thoughts = number(usage, "thoughtsTokenCount");
            self.usage = Some(Usage::from_totals(
                "google",
                number(usage, "promptTokenCount"),
                number(usage, "candidatesTokenCount").map(|count| count + thoughts.unwrap_or(0.0)),
                number(usage, "totalTokenCount"),
                number(usage, "cachedContentTokenCount"),
                thoughts,
                usage,
            ));
        }
        let candidate = &event["candidates"][0];
        if let Some(reason) = text(candidate, "finishReason") {
            self.finish_reason = Some(reason.to_owned());
        }
        for part in candidate["content"]["parts"]
            .as_array()
            .into_iter()
            .flatten()
        {
            self.part(part, events);
        }
    }

    fn part(&mut self, part: &Value, events: &mut Vec<Event>) {
        let signature = filled(part, "thoughtSignature");
        let thought = part["thought"] == true;
        if let (true, Some(signature)) = (thought, signature) {
            self.signature = Some(signature.to_owned());
        }
        let call = part.get("functionCall");
        let content = filled(part, "text");
        if let (true, Some(text)) = (thought, content) {
            let id = "reasoning-0".to_owned();
            self.lifecycle
                .reasoning_delta(events, id, text, signed(signature));
            return;
        }
        if content.is_none() && call.is_none() {
            return;
        }
        self.lifecycle
            .reasoning_end(events, "reasoning-0", signed(self.signature.as_deref()));
        if let Some(text) = content {
            self.lifecycle.text_delta(events, "text-0".to_owned(), text);
        } else if let Some(call) = call {
            self.lifecycle.step_start(events);
            events.push(Event::ToolCall {
                id: format!("tool_{}", self.calls),
                name: text(call, "name").unwrap_or_default().to_owned(),
                input: call["args"].clone(),
                provider_executed: None,
                provider_metadata: signed(signature),
            });
            self.calls += 1;
        }
    }

    pub fn halt(mut self) -> Vec<Event> {
        let mut events = Vec::new();
        let reason = self.finish_reason.as_deref();
        if reason.is_none_or(str::is_empty) && self.usage.is_none() {
            return events;
        }
        if self.signature.is_some() {
            self.lifecycle.reasoning_end(
                &mut events,
                "reasoning-0",
                signed(self.signature.as_deref()),
            );
        }
        let reason = finish_reason(reason, self.calls > 0);
        self.lifecycle.finish(&mut events, reason, self.usage, None);
        events
    }
}
