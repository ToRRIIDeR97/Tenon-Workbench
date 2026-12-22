use serde_json::{json, Value};

use super::lifecycle::Lifecycle;
use super::tools::{js_ordered, Tool, Tools};
use super::usage::number;
use super::*;
use crate::json::js_number;
use crate::sessions::{maybe, need};

static CACHED: Shape = Shape::Object(&[maybe("cached_tokens", NUMBER)]);
static REASONING: Shape = Shape::Object(&[maybe("reasoning_tokens", NUMBER)]);
static USAGE: Shape = Shape::Object(&[
    maybe("input_tokens", NUMBER),
    maybe("input_tokens_details", Shape::Nullable(&CACHED)),
    maybe("output_tokens", NUMBER),
    maybe("output_tokens_details", Shape::Nullable(&REASONING)),
    maybe("total_tokens", NUMBER),
]);
static INCOMPLETE: Shape = Shape::Object(&[need("reason", TEXT)]);
static ERROR: Shape = Shape::Object(&[
    maybe("code", TEXT_OR_NULL),
    maybe("message", TEXT_OR_NULL),
    maybe("param", TEXT_OR_NULL),
]);
const ITEM: Shape = Shape::Object(&[
    need("type", TEXT),
    maybe("id", TEXT),
    maybe("call_id", TEXT),
    maybe("name", TEXT),
    maybe("arguments", TEXT),
    maybe("status", TEXT),
    maybe("action", Shape::Any),
    maybe("queries", Shape::Any),
    maybe("results", Shape::Any),
    maybe("code", TEXT),
    maybe("container_id", TEXT),
    maybe("outputs", Shape::Any),
    maybe("server_label", TEXT),
    maybe("output", Shape::Any),
    maybe("error", Shape::Any),
    maybe("encrypted_content", TEXT_OR_NULL),
]);
pub static EVENT: Shape = Shape::Object(&[
    need("type", TEXT),
    maybe("delta", TEXT),
    maybe("item_id", TEXT),
    maybe("summary_index", NUMBER),
    maybe("item", ITEM),
    maybe(
        "response",
        Shape::Object(&[
            maybe("id", TEXT),
            maybe("service_tier", TEXT_OR_NULL),
            maybe("incomplete_details", Shape::Nullable(&INCOMPLETE)),
            maybe("usage", Shape::Nullable(&USAGE)),
            maybe("error", Shape::Nullable(&ERROR)),
        ]),
    ),
    maybe("code", TEXT),
    maybe("message", TEXT),
    maybe("param", TEXT),
]);

#[derive(Clone, Copy, PartialEq)]
enum Summary {
    Active,
    CanConclude,
    Concluded,
}

struct Reasoning {
    id: String,
    encrypted: Value,
    parts: Vec<(String, Summary)>,
}

impl Reasoning {
    fn set(&mut self, key: String, status: Summary) {
        match self.parts.iter_mut().find(|(name, _)| *name == key) {
            Some((_, current)) => *current = status,
            None => self.parts.push((key, status)),
        }
        js_ordered(&mut self.parts);
    }
}

pub struct State {
    tools: Tools,
    called: bool,
    lifecycle: Lifecycle,
    reasoning: Vec<Reasoning>,
    stored: bool,
}

fn openai(fields: Value) -> Value {
    metadata("openai", fields)
}

fn encrypted(item: &Value) -> Value {
    item.get("encrypted_content")
        .cloned()
        .unwrap_or(Value::Null)
}

fn reasoning_metadata(id: &str, encrypted: &Value) -> Value {
    openai(json!({ "itemId": id, "reasoningEncryptedContent": encrypted }))
}

fn finish_reason(response: &Value, called: bool) -> FinishReason {
    match text(&response["incomplete_details"], "reason") {
        Some("max_output_tokens") => FinishReason::Length,
        Some("content_filter") => FinishReason::ContentFilter,
        _ if called => FinishReason::ToolCalls,
        None => FinishReason::Stop,
        Some(_) => FinishReason::Unknown,
    }
}

fn map_usage(usage: &Value) -> Usage {
    Usage::from_totals(
        "openai",
        number(usage, "input_tokens"),
        number(usage, "output_tokens"),
        number(usage, "total_tokens"),
        number(&usage["input_tokens_details"], "cached_tokens"),
        number(&usage["output_tokens_details"], "reasoning_tokens"),
        usage,
    )
}

fn hosted_tool(item: &Value) -> Option<(&'static str, Value)> {
    let or = |name: &str, fallback: Value| match item.get(name) {
        None | Some(Value::Null) => fallback,
        Some(value) => value.clone(),
    };
    let field = |name| (name, item.get(name));
    Some(match text(item, "type")? {
        "web_search_call" => ("web_search", or("action", json!({}))),
        "web_search_preview_call" => ("web_search_preview", or("action", json!({}))),
        "file_search_call" => (
            "file_search",
            json!({ "queries": or("queries", json!([])) }),
        ),
        "code_interpreter_call" => (
            "code_interpreter",
            object([field("code"), field("container_id")]),
        ),
        "computer_use_call" => ("computer_use", or("action", json!({}))),
        "image_generation_call" => ("image_generation", json!({})),
        "mcp_call" => (
            "mcp",
            object([field("server_label"), field("name"), field("arguments")]),
        ),
        "local_shell_call" => ("local_shell", or("action", json!({}))),
        _ => return None,
    })
}

fn failure(event: &Value, fallback: &str) -> Event {
    let nested = &event["response"]["error"];
    let message = filled(event, "message").or_else(|| filled(nested, "message"));
    let code = filled(event, "code").or_else(|| filled(nested, "code"));
    let shown = match (code, message) {
        (Some(code), Some(message)) => format!("{code}: {message}"),
        (code, message) => message.or(code).unwrap_or(fallback).to_owned(),
    };
    let overflow = code == Some("context_length_exceeded") || is_context_overflow(&shown);
    provider_error(shown, overflow)
}

pub fn terminal(event: &Value) -> bool {
    matches!(
        text(event, "type"),
        Some("response.completed" | "response.incomplete" | "response.failed")
    )
}

impl State {
    pub fn new(store: Option<bool>) -> State {
        State {
            tools: Tools::new("openai-responses"),
            called: false,
            lifecycle: Lifecycle::default(),
            reasoning: Vec::new(),
            stored: store != Some(false),
        }
    }

    fn known(&self, id: &str) -> Option<usize> {
        self.reasoning.iter().position(|item| item.id == id)
    }

    pub fn step(&mut self, event: &Value, events: &mut Vec<Event>) -> Result<(), Fault> {
        match text(event, "type").unwrap_or_default() {
            "response.output_text.delta" => {
                if let Some(delta) = filled(event, "delta") {
                    let id = text(event, "item_id").unwrap_or("text-0").to_owned();
                    self.lifecycle.text_delta(events, id, delta);
                }
            }
            "response.reasoning_text.delta"
            | "response.reasoning_summary.delta"
            | "response.reasoning_summary_text.delta" => {
                if let Some(delta) = filled(event, "delta") {
                    let item = text(event, "item_id").unwrap_or("reasoning-0");
                    let index = number(event, "summary_index");
                    let id = if index.is_some() || self.known(item).is_some() {
                        format!("{item}:{}", js_number(index.unwrap_or(0.0)))
                    } else {
                        item.to_owned()
                    };
                    self.lifecycle.reasoning_delta(events, id, delta, None);
                }
            }
            "response.reasoning_summary_part.added" => self.summary_added(event, events),
            "response.reasoning_summary_part.done" => self.summary_done(event, events),
            "response.output_item.added" => self.item_added(&event["item"], events),
            "response.function_call_arguments.delta" => {
                if let (Some(id), Some(delta)) = (filled(event, "item_id"), filled(event, "delta"))
                {
                    let appended = self.tools.append_existing(
                        id,
                        delta,
                        "OpenAI Responses tool argument delta is missing its tool call",
                    )?;
                    self.lifecycle.step_start(events);
                    events.extend(appended);
                }
            }
            "response.output_item.done" => self.item_done(&event["item"], events)?,
            "response.completed" | "response.incomplete" => {
                let response = &event["response"];
                let named = filled(response, "id").or_else(|| filled(response, "service_tier"));
                let details = object([
                    ("responseId", response.get("id")),
                    ("serviceTier", response.get("service_tier")),
                ]);
                let usage = response.get("usage").filter(|usage| usage.is_object());
                self.lifecycle.finish(
                    events,
                    finish_reason(response, self.called),
                    usage.map(map_usage),
                    named.map(|_| openai(details)),
                );
            }
            "response.failed" => {
                events.push(failure(event, "OpenAI Responses response failed"));
            }
            "error" => events.push(failure(event, "OpenAI Responses stream error")),
            _ => {}
        }
        Ok(())
    }

    fn item_added(&mut self, item: &Value, events: &mut Vec<Event>) {
        let (Some(kind), Some(id)) = (text(item, "type"), filled(item, "id")) else {
            return;
        };
        match kind {
            "reasoning" => {
                let encrypted = encrypted(item);
                self.lifecycle.reasoning_start(
                    events,
                    &format!("{id}:0"),
                    Some(reasoning_metadata(id, &encrypted)),
                );
                let added = Reasoning {
                    id: id.to_owned(),
                    encrypted,
                    parts: vec![("0".to_owned(), Summary::Active)],
                };
                match self.known(id) {
                    Some(index) => self.reasoning[index] = added,
                    None => self.reasoning.push(added),
                }
            }
            "function_call" => {
                let provider_metadata = Some(openai(json!({ "itemId": id })));
                let call = text(item, "call_id").unwrap_or(id).to_owned();
                let name = text(item, "name").unwrap_or_default().to_owned();
                self.lifecycle.step_start(events);
                self.tools.start(
                    id,
                    Tool {
                        id: call.clone(),
                        name: name.clone(),
                        input: text(item, "arguments").unwrap_or_default().to_owned(),
                        executed: false,
                        metadata: provider_metadata.clone(),
                    },
                );
                events.push(Event::ToolInputStart {
                    id: call,
                    name,
                    provider_metadata,
                });
            }
            _ => {}
        }
    }

    fn summary_added(&mut self, event: &Value, events: &mut Vec<Event>) {
        let (Some(id), Some(index)) = (filled(event, "item_id"), number(event, "summary_index"))
        else {
            return;
        };
        let known = self.known(id);
        if index == 0.0 && known.is_some() {
            return;
        }
        let position = known.unwrap_or_else(|| {
            self.reasoning.push(Reasoning {
                id: id.to_owned(),
                encrypted: Value::Null,
                parts: Vec::new(),
            });
            self.reasoning.len() - 1
        });
        let item = &mut self.reasoning[position];
        for (part, status) in &mut item.parts {
            if *status == Summary::CanConclude {
                *status = Summary::Concluded;
                self.lifecycle.reasoning_end(
                    events,
                    &format!("{id}:{part}"),
                    Some(openai(json!({ "itemId": id }))),
                );
            }
        }
        let part = js_number(index);
        self.lifecycle.reasoning_start(
            events,
            &format!("{id}:{part}"),
            Some(reasoning_metadata(id, &item.encrypted)),
        );
        item.set(part, Summary::Active);
    }

    fn summary_done(&mut self, event: &Value, events: &mut Vec<Event>) {
        let (Some(id), Some(index)) = (filled(event, "item_id"), number(event, "summary_index"))
        else {
            return;
        };
        let Some(position) = self.known(id) else {
            return;
        };
        let part = js_number(index);
        let status = if self.stored {
            self.lifecycle.reasoning_end(
                events,
                &format!("{id}:{part}"),
                Some(openai(json!({ "itemId": id }))),
            );
            Summary::Concluded
        } else {
            Summary::CanConclude
        };
        self.reasoning[position].set(part, status);
    }

    fn item_done(&mut self, item: &Value, events: &mut Vec<Event>) -> Result<(), Fault> {
        let (Some(kind), Some(id)) = (text(item, "type"), filled(item, "id")) else {
            return Ok(());
        };
        if kind == "function_call" {
            let (Some(call), Some(name)) = (filled(item, "call_id"), filled(item, "name")) else {
                return Ok(());
            };
            if !self.tools.contains(id) {
                self.tools.start(
                    id,
                    Tool {
                        id: call.to_owned(),
                        name: name.to_owned(),
                        ..Tool::default()
                    },
                );
            }
            let finished = self.tools.finish(id, text(item, "arguments"))?;
            self.lifecycle.step_start(events);
            events.extend(finished);
            self.called = true;
        } else if let Some((name, input)) = hosted_tool(item) {
            let provider_metadata = openai(json!({ "itemId": id }));
            let error = item.get("error").filter(|error| !error.is_null());
            self.lifecycle.step_start(events);
            events.push(Event::ToolCall {
                id: id.to_owned(),
                name: name.to_owned(),
                input,
                provider_executed: Some(true),
                provider_metadata: Some(provider_metadata.clone()),
            });
            events.push(Event::ToolResult {
                id: id.to_owned(),
                name: name.to_owned(),
                result: ToolResult {
                    kind: if error.is_some() { "error" } else { "json" },
                    value: Some(error.unwrap_or(item).clone()),
                },
                provider_executed: true,
                provider_metadata,
            });
        } else if kind == "reasoning" {
            self.reasoning_done(id, reasoning_metadata(id, &encrypted(item)), events);
        }
        Ok(())
    }

    fn reasoning_done(&mut self, id: &str, provider_metadata: Value, events: &mut Vec<Event>) {
        if let Some(position) = self.known(id) {
            for (part, status) in self.reasoning.remove(position).parts {
                if status != Summary::Concluded {
                    self.lifecycle.reasoning_end(
                        events,
                        &format!("{id}:{part}"),
                        Some(provider_metadata.clone()),
                    );
                }
            }
            return;
        }
        if !self.lifecycle.reasoning_open(id) {
            self.lifecycle
                .reasoning_start(events, id, Some(provider_metadata.clone()));
        }
        self.lifecycle
            .reasoning_end(events, id, Some(provider_metadata));
    }
}
