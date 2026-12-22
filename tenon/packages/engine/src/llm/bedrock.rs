use serde_json::{json, Value};

use super::lifecycle::Lifecycle;
use super::tools::{Tool, Tools};
use super::usage::{number, sum};
use super::*;
use crate::json::js_number;
use crate::sessions::{maybe, need};

const FAILURE: Shape = Shape::Object(&[need("message", TEXT)]);

pub static EVENT: Shape = Shape::Object(&[
    maybe("messageStart", Shape::Object(&[need("role", TEXT)])),
    maybe(
        "contentBlockStart",
        Shape::Object(&[
            need("contentBlockIndex", NUMBER),
            maybe(
                "start",
                Shape::Object(&[maybe(
                    "toolUse",
                    Shape::Object(&[need("toolUseId", TEXT), need("name", TEXT)]),
                )]),
            ),
        ]),
    ),
    maybe(
        "contentBlockDelta",
        Shape::Object(&[
            need("contentBlockIndex", NUMBER),
            maybe(
                "delta",
                Shape::Object(&[
                    maybe("text", TEXT),
                    maybe("toolUse", Shape::Object(&[need("input", TEXT)])),
                    maybe(
                        "reasoningContent",
                        Shape::Object(&[maybe("text", TEXT), maybe("signature", TEXT)]),
                    ),
                ]),
            ),
        ]),
    ),
    maybe(
        "contentBlockStop",
        Shape::Object(&[need("contentBlockIndex", NUMBER)]),
    ),
    maybe("messageStop", Shape::Object(&[need("stopReason", TEXT)])),
    maybe(
        "metadata",
        Shape::Object(&[maybe(
            "usage",
            Shape::Object(&[
                maybe("inputTokens", NUMBER),
                maybe("outputTokens", NUMBER),
                maybe("totalTokens", NUMBER),
                maybe("cacheReadInputTokens", NUMBER),
                maybe("cacheWriteInputTokens", NUMBER),
            ]),
        )]),
    ),
    maybe("internalServerException", FAILURE),
    maybe("modelStreamErrorException", FAILURE),
    maybe("validationException", FAILURE),
    maybe("throttlingException", FAILURE),
    maybe("serviceUnavailableException", FAILURE),
]);

pub struct State {
    tools: Tools,
    finish: Option<(FinishReason, Option<Usage>)>,
    called: bool,
    lifecycle: Lifecycle,
    signatures: Vec<(String, String)>,
}

impl Default for State {
    fn default() -> State {
        State {
            tools: Tools::new("bedrock-converse"),
            finish: None,
            called: false,
            lifecycle: Lifecycle::default(),
            signatures: Vec::new(),
        }
    }
}

fn finish_reason(reason: &str) -> FinishReason {
    match reason {
        "end_turn" | "stop_sequence" => FinishReason::Stop,
        "max_tokens" => FinishReason::Length,
        "tool_use" => FinishReason::ToolCalls,
        "content_filtered" | "guardrail_intervened" => FinishReason::ContentFilter,
        _ => FinishReason::Unknown,
    }
}

fn map_usage(usage: &Value) -> Usage {
    let read = number(usage, "cacheReadInputTokens");
    let write = number(usage, "cacheWriteInputTokens");
    Usage {
        cache_read_input_tokens: read,
        cache_write_input_tokens: write,
        ..Usage::from_totals(
            "bedrock",
            number(usage, "inputTokens"),
            number(usage, "outputTokens"),
            number(usage, "totalTokens"),
            sum(&[read, write]).or(Some(0.0)),
            None,
            usage,
        )
    }
}

fn failure(event: &Value) -> Option<Event> {
    let message = |name: &str| text(event.get(name)?, "message").map(str::to_owned);
    let retried = message("internalServerException")
        .or_else(|| message("modelStreamErrorException"))
        .or_else(|| message("serviceUnavailableException"));
    if let Some(message) = retried {
        return Some(Event::ProviderError {
            message,
            classification: None,
            retryable: Some(true),
        });
    }
    let validation = message("validationException");
    let throttling = message("throttlingException");
    let overflow = validation.as_deref().is_some_and(is_context_overflow);
    let retryable = Some(throttling.is_some());
    Some(Event::ProviderError {
        message: validation.or(throttling)?,
        classification: overflow.then_some("context-overflow"),
        retryable,
    })
}

impl State {
    pub fn step(&mut self, event: &Value, events: &mut Vec<Event>) -> Result<(), Fault> {
        let index = |part: &Value| js_number(number(part, "contentBlockIndex").unwrap_or_default());
        let start = &event["contentBlockStart"];
        let delta = &event["contentBlockDelta"];
        if let Some(tool) = start["start"].get("toolUse") {
            let id = text(tool, "toolUseId").unwrap_or_default().to_owned();
            let name = text(tool, "name").unwrap_or_default().to_owned();
            self.lifecycle.step_start(events);
            self.tools.start(
                &index(start),
                Tool {
                    id: id.clone(),
                    name: name.clone(),
                    ..Tool::default()
                },
            );
            events.push(Event::ToolInputStart {
                id,
                name,
                provider_metadata: None,
            });
        } else if let Some(text) = filled(&delta["delta"], "text") {
            let id = format!("text-{}", index(delta));
            self.lifecycle.text_delta(events, id, text);
        } else if let Some(reasoning) = delta["delta"].get("reasoningContent") {
            let index = index(delta);
            if let Some(text) = filled(reasoning, "text") {
                let id = format!("reasoning-{index}");
                self.lifecycle.reasoning_delta(events, id, text, None);
            }
            if let Some(signature) = filled(reasoning, "signature") {
                self.signatures.retain(|(known, _)| *known != index);
                self.signatures.push((index, signature.to_owned()));
            }
        } else if let Some(tool) = delta["delta"].get("toolUse") {
            let appended = self.tools.append_existing(
                &index(delta),
                text(tool, "input").unwrap_or_default(),
                "Bedrock Converse tool delta is missing its tool call",
            )?;
            if appended.is_some() {
                self.lifecycle.step_start(events);
                events.extend(appended);
            }
        } else if let Some(stop) = event.get("contentBlockStop") {
            self.block_stop(&index(stop), events)?;
        } else if let Some(stop) = event.get("messageStop") {
            let reason = finish_reason(text(stop, "stopReason").unwrap_or_default());
            let usage = self.finish.take().and_then(|(_, usage)| usage);
            self.finish = Some((reason, usage));
        } else if let Some(metadata) = event.get("metadata") {
            let reason = self
                .finish
                .take()
                .map_or(FinishReason::Stop, |(reason, _)| reason);
            self.finish = Some((reason, metadata.get("usage").map(map_usage)));
        } else {
            events.extend(failure(event));
        }
        Ok(())
    }

    fn block_stop(&mut self, index: &str, events: &mut Vec<Event>) -> Result<(), Fault> {
        let finished = self.tools.finish(index, None)?;
        let position = self.signatures.iter().position(|(known, _)| known == index);
        let signature = position.map(|position| self.signatures.remove(position).1);
        if finished.is_empty() {
            self.lifecycle.text_end(events, &format!("text-{index}"));
            self.lifecycle.reasoning_end(
                events,
                &format!("reasoning-{index}"),
                signature.map(|signature| metadata("bedrock", json!({ "signature": signature }))),
            );
        } else {
            self.lifecycle.step_start(events);
            events.extend(finished);
            self.called = true;
        }
        Ok(())
    }

    pub fn halt(mut self) -> Vec<Event> {
        let mut events = Vec::new();
        if let Some((reason, usage)) = self.finish {
            let reason = match reason {
                FinishReason::Stop if self.called => FinishReason::ToolCalls,
                reason => reason,
            };
            self.lifecycle.finish(&mut events, reason, usage, None);
        }
        events
    }
}
