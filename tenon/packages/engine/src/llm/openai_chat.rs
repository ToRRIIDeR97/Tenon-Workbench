use serde_json::Value;

use super::lifecycle::Lifecycle;
use super::tools::Tools;
use super::usage::number;
use super::*;
use crate::json::js_number;
use crate::sessions::{maybe, need};

static CACHED: Shape = Shape::Object(&[maybe("cached_tokens", NUMBER)]);
static REASONING: Shape = Shape::Object(&[maybe("reasoning_tokens", NUMBER)]);
static USAGE: Shape = Shape::Object(&[
    maybe("prompt_tokens", NUMBER),
    maybe("completion_tokens", NUMBER),
    maybe("total_tokens", NUMBER),
    maybe("prompt_tokens_details", Shape::Nullable(&CACHED)),
    maybe("completion_tokens_details", Shape::Nullable(&REASONING)),
]);
static FUNCTION: Shape = Shape::Object(&[
    maybe("name", TEXT_OR_NULL),
    maybe("arguments", TEXT_OR_NULL),
]);
static TOOL_CALL: Shape = Shape::Object(&[
    need("index", NUMBER),
    maybe("id", TEXT_OR_NULL),
    maybe("function", Shape::Nullable(&FUNCTION)),
]);
static TOOL_CALLS: Shape = Shape::List(&TOOL_CALL);
static DELTA: Shape = Shape::Object(&[
    maybe("content", TEXT_OR_NULL),
    maybe("reasoning_content", TEXT_OR_NULL),
    maybe("tool_calls", Shape::Nullable(&TOOL_CALLS)),
]);
static CHOICE: Shape = Shape::Object(&[
    maybe("delta", Shape::Nullable(&DELTA)),
    maybe("finish_reason", TEXT_OR_NULL),
]);
pub static EVENT: Shape = Shape::Object(&[
    need("choices", Shape::List(&CHOICE)),
    maybe("usage", Shape::Nullable(&USAGE)),
]);

pub struct State {
    tools: Tools,
    calls: Vec<Event>,
    usage: Option<Usage>,
    finish_reason: Option<FinishReason>,
    lifecycle: Lifecycle,
}

impl Default for State {
    fn default() -> State {
        State {
            tools: Tools::new("openai-chat"),
            calls: Vec::new(),
            usage: None,
            finish_reason: None,
            lifecycle: Lifecycle::default(),
        }
    }
}

fn finish_reason(reason: &str) -> FinishReason {
    match reason {
        "stop" => FinishReason::Stop,
        "length" => FinishReason::Length,
        "content_filter" => FinishReason::ContentFilter,
        "function_call" | "tool_calls" => FinishReason::ToolCalls,
        _ => FinishReason::Unknown,
    }
}

fn detail(usage: &Value, group: &str, name: &str) -> Option<f64> {
    number(usage.get(group)?, name)
}

impl State {
    pub fn step(&mut self, event: &Value, events: &mut Vec<Event>) -> Result<(), Fault> {
        if let Some(usage) = event.get("usage").filter(|usage| usage.is_object()) {
            self.usage = Some(Usage::from_totals(
                "openai",
                number(usage, "prompt_tokens"),
                number(usage, "completion_tokens"),
                number(usage, "total_tokens"),
                detail(usage, "prompt_tokens_details", "cached_tokens"),
                detail(usage, "completion_tokens_details", "reasoning_tokens"),
                usage,
            ));
        }
        let choice = &event["choices"][0];
        let delta = &choice["delta"];
        let calls = delta["tool_calls"]
            .as_array()
            .map_or(&[][..], Vec::as_slice);
        if let Some(text) = filled(delta, "reasoning_content") {
            self.lifecycle
                .reasoning_delta(events, "reasoning-0".to_owned(), text, None);
        }
        let content = filled(delta, "content");
        if content.is_some() || !calls.is_empty() {
            self.lifecycle.reasoning_end(events, "reasoning-0", None);
        }
        if let Some(text) = content {
            self.lifecycle.text_delta(events, "text-0".to_owned(), text);
        }
        for call in calls {
            let function = &call["function"];
            let appended = self.tools.append_or_start(
                &js_number(number(call, "index").unwrap_or_default()),
                text(call, "id"),
                text(function, "name"),
                text(function, "arguments").unwrap_or_default(),
                "OpenAI Chat tool call delta is missing id or name",
            )?;
            if !appended.is_empty() {
                self.lifecycle.step_start(events);
                events.extend(appended);
            }
        }
        if let Some(reason) = filled(choice, "finish_reason") {
            let first = self.finish_reason.replace(finish_reason(reason)).is_none();
            if first && !self.tools.is_empty() {
                self.calls = self.tools.finish_all()?;
            }
        }
        Ok(())
    }

    pub fn halt(mut self) -> Vec<Event> {
        let mut events = Vec::new();
        let called = !self.calls.is_empty();
        if called {
            self.lifecycle.step_start(&mut events);
            events.append(&mut self.calls);
        }
        if let Some(reason) = self.finish_reason {
            let reason = match reason {
                FinishReason::Stop if called => FinishReason::ToolCalls,
                reason => reason,
            };
            self.lifecycle.finish(&mut events, reason, self.usage, None);
        }
        events
    }
}
