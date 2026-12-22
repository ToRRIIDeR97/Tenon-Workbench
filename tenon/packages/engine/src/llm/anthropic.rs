use serde_json::{json, Value};

use super::lifecycle::Lifecycle;
use super::tools::{Tool, Tools};
use super::usage::{number, sum};
use super::*;
use crate::json::js_number;
use crate::sessions::{maybe, need};

const USAGE: Shape = Shape::Object(&[
    maybe("input_tokens", NUMBER),
    maybe("output_tokens", NUMBER),
    maybe("cache_creation_input_tokens", NUMBER_OR_NULL),
    maybe("cache_read_input_tokens", NUMBER_OR_NULL),
]);

pub static EVENT: Shape = Shape::Object(&[
    need("type", TEXT),
    maybe("index", NUMBER),
    maybe("message", Shape::Object(&[maybe("usage", USAGE)])),
    maybe(
        "content_block",
        Shape::Object(&[
            need("type", TEXT),
            maybe("id", TEXT),
            maybe("name", TEXT),
            maybe("text", TEXT),
            maybe("thinking", TEXT),
            maybe("signature", TEXT),
            maybe("input", Shape::Any),
            maybe("tool_use_id", TEXT),
            maybe("content", Shape::Any),
        ]),
    ),
    maybe(
        "delta",
        Shape::Object(&[
            maybe("type", TEXT),
            maybe("text", TEXT),
            maybe("thinking", TEXT),
            maybe("partial_json", TEXT),
            maybe("signature", TEXT),
            maybe("stop_reason", TEXT_OR_NULL),
            maybe("stop_sequence", TEXT_OR_NULL),
        ]),
    ),
    maybe("usage", USAGE),
    maybe(
        "error",
        Shape::Object(&[maybe("type", TEXT), maybe("message", TEXT)]),
    ),
]);

pub struct State {
    tools: Tools,
    usage: Option<Usage>,
    lifecycle: Lifecycle,
}

impl Default for State {
    fn default() -> State {
        State {
            tools: Tools::new("anthropic-messages"),
            usage: None,
            lifecycle: Lifecycle::default(),
        }
    }
}

fn finish_reason(reason: Option<&str>) -> FinishReason {
    match reason {
        Some("end_turn" | "stop_sequence" | "pause_turn") => FinishReason::Stop,
        Some("max_tokens") => FinishReason::Length,
        Some("tool_use") => FinishReason::ToolCalls,
        Some("refusal") => FinishReason::ContentFilter,
        _ => FinishReason::Unknown,
    }
}

fn totals(mut usage: Usage) -> Usage {
    usage.input_tokens = sum(&[
        usage.non_cached_input_tokens,
        usage.cache_read_input_tokens,
        usage.cache_write_input_tokens,
    ]);
    usage.total_tokens = sum(&[usage.input_tokens, usage.output_tokens]);
    usage
}

fn map_usage(usage: &Value) -> Usage {
    totals(Usage {
        output_tokens: number(usage, "output_tokens"),
        non_cached_input_tokens: number(usage, "input_tokens"),
        cache_read_input_tokens: number(usage, "cache_read_input_tokens"),
        cache_write_input_tokens: number(usage, "cache_creation_input_tokens"),
        provider_metadata: metadata("anthropic", usage.clone()),
        ..Usage::default()
    })
}

fn merge_usage(left: Option<Usage>, right: Option<Usage>) -> Option<Usage> {
    let (Some(left), Some(right)) = (&left, &right) else {
        return left.or(right);
    };
    let mut raw = left.provider_metadata["anthropic"].clone();
    if let (Some(raw), Some(newer)) = (
        raw.as_object_mut(),
        right.provider_metadata["anthropic"].as_object(),
    ) {
        raw.extend(newer.clone());
    }
    Some(totals(Usage {
        output_tokens: right.output_tokens.or(left.output_tokens),
        non_cached_input_tokens: right
            .non_cached_input_tokens
            .or(left.non_cached_input_tokens),
        cache_read_input_tokens: right
            .cache_read_input_tokens
            .or(left.cache_read_input_tokens),
        cache_write_input_tokens: right
            .cache_write_input_tokens
            .or(left.cache_write_input_tokens),
        provider_metadata: metadata("anthropic", raw),
        ..Usage::default()
    }))
}

fn server_tool_result(block: &Value) -> Option<Event> {
    let kind = text(block, "type")?;
    let name = match kind {
        "web_search_tool_result" => "web_search",
        "code_execution_tool_result" => "code_execution",
        "web_fetch_tool_result" => "web_fetch",
        _ => return None,
    };
    let content = block.get("content");
    let failed = content
        .and_then(|content| text(content, "type"))
        .is_some_and(|kind| kind.ends_with("_tool_result_error"));
    Some(Event::ToolResult {
        id: text(block, "tool_use_id").unwrap_or_default().to_owned(),
        name: name.to_owned(),
        result: ToolResult {
            kind: if failed { "error" } else { "json" },
            value: content.cloned(),
        },
        provider_executed: true,
        provider_metadata: metadata("anthropic", json!({ "blockType": kind })),
    })
}

impl State {
    pub fn step(&mut self, event: &Value, events: &mut Vec<Event>) -> Result<(), Fault> {
        let index = number(event, "index").map(js_number);
        let block_id = |kind: &str| format!("{kind}-{}", index.as_deref().unwrap_or("0"));
        match text(event, "type").unwrap_or_default() {
            "message_start" => {
                let usage = event
                    .get("message")
                    .and_then(|message| message.get("usage"));
                self.usage = merge_usage(self.usage.take(), usage.map(map_usage));
            }
            "content_block_start" => {
                if let Some(block) = event.get("content_block") {
                    self.block_start(block, index.as_deref(), block_id, events);
                }
            }
            "content_block_delta" => {
                if let Some(delta) = event.get("delta") {
                    self.block_delta(delta, index.as_deref(), block_id, events)?;
                }
            }
            "content_block_stop" => {
                let Some(index) = &index else { return Ok(()) };
                let finished = self.tools.finish(index, None)?;
                if finished.is_empty() {
                    self.lifecycle.text_end(events, &block_id("text"));
                    self.lifecycle
                        .reasoning_end(events, &block_id("reasoning"), None);
                } else {
                    self.lifecycle.step_start(events);
                    events.extend(finished);
                }
            }
            "message_delta" => {
                self.usage = merge_usage(self.usage.take(), event.get("usage").map(map_usage));
                let delta = event.get("delta").unwrap_or(&Value::Null);
                self.lifecycle.finish(
                    events,
                    finish_reason(text(delta, "stop_reason")),
                    self.usage.clone(),
                    filled(delta, "stop_sequence")
                        .map(|stop| metadata("anthropic", json!({ "stopSequence": stop }))),
                );
            }
            "error" => {
                let error = event.get("error").unwrap_or(&Value::Null);
                let message = filled(error, "message");
                events.push(provider_error(
                    match (filled(error, "type"), message) {
                        (Some(kind), Some(message)) => format!("{kind}: {message}"),
                        (kind, message) => message
                            .or(kind)
                            .unwrap_or("Anthropic Messages stream error")
                            .to_owned(),
                    },
                    is_context_overflow(message.unwrap_or_default()),
                ));
            }
            _ => {}
        }
        Ok(())
    }

    fn block_start(
        &mut self,
        block: &Value,
        index: Option<&str>,
        block_id: impl Fn(&str) -> String,
        events: &mut Vec<Event>,
    ) {
        let kind = text(block, "type").unwrap_or_default();
        if let ("tool_use" | "server_tool_use", Some(index)) = (kind, index) {
            let id = text(block, "id").unwrap_or(index).to_owned();
            let name = text(block, "name").unwrap_or_default().to_owned();
            self.lifecycle.step_start(events);
            self.tools.start(
                index,
                Tool {
                    id: id.clone(),
                    name: name.clone(),
                    executed: kind == "server_tool_use",
                    ..Tool::default()
                },
            );
            events.push(Event::ToolInputStart {
                id,
                name,
                provider_metadata: None,
            });
        } else if let ("text", Some(text)) = (kind, filled(block, "text")) {
            self.lifecycle.text_delta(events, block_id("text"), text);
        } else if let ("thinking", Some(text)) = (kind, filled(block, "thinking")) {
            self.lifecycle
                .reasoning_delta(events, block_id("reasoning"), text, None);
        } else if let Some(result) = server_tool_result(block) {
            self.lifecycle.step_start(events);
            events.push(result);
        }
    }

    fn block_delta(
        &mut self,
        delta: &Value,
        index: Option<&str>,
        block_id: impl Fn(&str) -> String,
        events: &mut Vec<Event>,
    ) -> Result<(), Fault> {
        match text(delta, "type").unwrap_or_default() {
            "text_delta" => {
                if let Some(text) = filled(delta, "text") {
                    self.lifecycle.text_delta(events, block_id("text"), text);
                }
            }
            "thinking_delta" => {
                if let Some(text) = filled(delta, "thinking") {
                    self.lifecycle
                        .reasoning_delta(events, block_id("reasoning"), text, None);
                }
            }
            "signature_delta" => {
                if let Some(signature) = filled(delta, "signature") {
                    let signature = metadata("anthropic", json!({ "signature": signature }));
                    self.lifecycle
                        .reasoning_end(events, &block_id("reasoning"), Some(signature));
                }
            }
            "input_json_delta" => {
                if let (Some(index), Some(text)) = (index, filled(delta, "partial_json")) {
                    let appended = self.tools.append_existing(
                        index,
                        text,
                        "Anthropic Messages tool argument delta is missing its tool call",
                    )?;
                    self.lifecycle.step_start(events);
                    events.extend(appended);
                }
            }
            _ => {}
        }
        Ok(())
    }
}
