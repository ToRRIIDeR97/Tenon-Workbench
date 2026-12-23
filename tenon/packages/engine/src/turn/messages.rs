use serde_json::{json, Value};

use super::history::is_error;
use super::{truthy, Fields, Model};
use crate::json::{js_trim, utf16_len};

const ATTACHED: &str = "Attached media from tool result:";

#[derive(Debug, Clone, Copy, Default)]
pub struct Options {
    pub strip_media: bool,
    pub tool_output_max: Option<usize>,
}

pub fn is_media(mime: &str) -> bool {
    mime.starts_with("image/") || mime == "application/pdf"
}

fn text<'a>(value: &'a Value, name: &str) -> &'a str {
    value[name].as_str().unwrap_or_default()
}

fn part(entries: Vec<(&str, Option<Value>)>) -> Value {
    let present = entries
        .into_iter()
        .filter_map(|(name, value)| Some((name.to_owned(), value?)));
    Value::Object(present.collect())
}

fn present(value: &Value) -> Option<Value> {
    (!value.is_null()).then(|| value.clone())
}

fn takes_media_in_results(model: &Model, mime: &str) -> bool {
    match model.api.npm.as_str() {
        "@ai-sdk/anthropic"
        | "@ai-sdk/openai"
        | "@ai-sdk/amazon-bedrock/mantle"
        | "@ai-sdk/google-vertex/anthropic" => true,
        "@ai-sdk/amazon-bedrock" | "@ai-sdk/xai" => mime.starts_with("image/"),
        "@ai-sdk/google" => {
            let id = model.api.id.to_lowercase();
            id.contains("gemini-3") && !id.contains("gemini-2")
        }
        _ => false,
    }
}

fn shortened(output: &str, most: Option<usize>) -> String {
    let length = utf16_len(output);
    match most.filter(|&most| most > 0 && length > most) {
        None => output.to_owned(),
        Some(most) => {
            let units: Vec<u16> = output.encode_utf16().take(most).collect();
            format!(
                "{}\n[Tool output truncated for compaction: omitted {} chars]",
                String::from_utf16_lossy(&units),
                length - most
            )
        }
    }
}

fn file(url: &Value, mime: &Value, filename: &Value) -> Value {
    part(vec![
        ("type", Some("file".into())),
        ("mediaType", Some(mime.clone())),
        ("filename", present(filename)),
        ("data", Some(url.clone())),
    ])
}

fn plain(text: &str) -> Value {
    json!({ "type": "text", "text": text })
}

fn user(parts: &[Value], options: Options) -> Vec<Value> {
    let mut content = Vec::new();
    for item in parts {
        match text(item, "type") {
            "text" if !truthy(&item["ignored"]) && !text(item, "text").is_empty() => {
                content.push(plain(text(item, "text")));
            }
            "file" => {
                let mime = text(item, "mime");
                if mime == "text/plain" || mime == "application/x-directory" {
                    continue;
                }
                if options.strip_media && is_media(mime) {
                    let name = item["filename"].as_str().unwrap_or("file");
                    content.push(plain(&format!("[Attached {mime}: {name}]")));
                } else {
                    content.push(file(&item["url"], &item["mime"], &item["filename"]));
                }
            }
            "compaction" => content.push(plain("What did we do so far?")),
            "subtask" => content.push(plain("The following tool was executed by the user")),
            _ => {}
        }
    }
    content
}

fn result_output(output: &str, attachments: &[Value]) -> Value {
    if attachments.is_empty() {
        return json!({ "type": "text", "value": output });
    }
    let mut value = Vec::new();
    if !output.is_empty() {
        value.push(plain(output));
    }
    for attachment in attachments {
        let url = text(attachment, "url").strip_prefix("data:");
        if let Some((_, data)) = url.and_then(|url| url.split_once(',')) {
            value.push(json!({ "type": "media", "mediaType": attachment["mime"], "data": data }));
        }
    }
    json!({ "type": "content", "value": value })
}

enum Outcome {
    Output(Value),
    Error(String),
}

#[derive(Default)]
struct Block {
    content: Vec<Value>,
    results: Vec<Value>,
}

impl Block {
    fn tool(&mut self, item: &Value, outcome: Outcome, same_model: bool) {
        let metadata = item["metadata"].as_object();
        let executed = truthy(&item["metadata"]["providerExecuted"]);
        let options = metadata.filter(|_| same_model).and_then(|metadata| {
            let mut rest = metadata.clone();
            rest.shift_remove("providerExecuted");
            (!rest.is_empty()).then_some(Value::Object(rest))
        });
        let input = &item["state"]["input"];
        let input = match outcome {
            Outcome::Error(_) => present(input),
            Outcome::Output(_) => Some(input.clone()),
        };
        self.content.push(part(vec![
            ("type", Some("tool-call".into())),
            ("toolCallId", Some(item["callID"].clone())),
            ("toolName", Some(item["tool"].clone())),
            ("input", input),
            ("providerExecuted", executed.then_some(true.into())),
            ("providerOptions", options.clone()),
        ]));
        let output = match outcome {
            Outcome::Output(output) => output,
            Outcome::Error(error) if executed => json!({ "type": "error-json", "value": error }),
            Outcome::Error(error) => json!({ "type": "error-text", "value": error }),
        };
        let result = part(vec![
            ("type", Some("tool-result".into())),
            ("toolCallId", Some(item["callID"].clone())),
            ("toolName", Some(item["tool"].clone())),
            ("output", Some(output)),
            ("providerOptions", options),
        ]);
        if executed {
            self.content.push(result);
        } else {
            self.results.push(result);
        }
    }

    fn flush(&mut self, out: &mut Vec<Value>) {
        let block = std::mem::take(self);
        if !block.content.is_empty() {
            out.push(json!({ "role": "assistant", "content": block.content }));
        }
        if !block.results.is_empty() {
            out.push(json!({ "role": "tool", "content": block.results }));
        }
    }
}

fn failed(info: &Value, parts: &[Value]) -> bool {
    let started = |part: &Value| !matches!(text(part, "type"), "step-start" | "reasoning");
    truthy(&info["error"])
        && !(is_error(&info["error"], "MessageAbortedError") && parts.iter().any(started))
}

fn assistant(message: &Value, parts: &[Value], model: &Model, options: Options) -> Vec<Value> {
    let info = &message["info"];
    let same_model =
        info["providerID"] == model.provider_id.as_str() && info["modelID"] == model.id.as_str();
    let signed = parts.iter().any(|part| {
        text(part, "type") == "reasoning" && !part["metadata"]["anthropic"]["signature"].is_null()
    });
    let mut out = Vec::new();
    let mut block = Block::default();
    let mut media = Vec::new();
    for item in parts {
        let metadata = present(&item["metadata"]).filter(|_| same_model);
        match text(item, "type") {
            "text" => {
                let said = text(item, "text");
                let said = if said.is_empty() && signed { " " } else { said };
                block.content.push(part(vec![
                    ("type", Some("text".into())),
                    ("text", Some(said.into())),
                    ("providerOptions", metadata),
                ]));
            }
            "reasoning" if same_model => block.content.push(part(vec![
                ("type", Some("reasoning".into())),
                ("text", Some(item["text"].clone())),
                ("providerOptions", metadata),
            ])),
            "reasoning" => {
                if !js_trim(text(item, "text")).is_empty() {
                    block.content.push(plain(text(item, "text")));
                }
            }
            "step-start" => block.flush(&mut out),
            "tool" => {
                let state = &item["state"];
                let outcome = match text(state, "status") {
                    "completed" => {
                        let compacted = truthy(&state["time"]["compacted"]);
                        let attachments = state["attachments"].as_array();
                        let attachments =
                            attachments.filter(|_| !compacted && !options.strip_media);
                        let (kept, moved): (Vec<Value>, Vec<Value>) = attachments
                            .into_iter()
                            .flatten()
                            .cloned()
                            .partition(|item| {
                                let mime = text(item, "mime");
                                !is_media(mime) || takes_media_in_results(model, mime)
                            });
                        media.extend(moved);
                        let output = if compacted {
                            "[Old tool result content cleared]".to_owned()
                        } else {
                            shortened(text(state, "output"), options.tool_output_max)
                        };
                        Outcome::Output(result_output(&output, &kept))
                    }
                    "error" => {
                        let metadata = &state["metadata"];
                        let output = metadata["output"].as_str();
                        match output.filter(|_| metadata["interrupted"] == true) {
                            Some(output) => Outcome::Output(result_output(output, &[])),
                            None => Outcome::Error(text(state, "error").to_owned()),
                        }
                    }
                    _ => Outcome::Error("[Tool execution was interrupted]".to_owned()),
                };
                block.tool(item, outcome, same_model);
            }
            _ => {}
        }
    }
    block.flush(&mut out);
    if !media.is_empty() {
        let files = media
            .iter()
            .map(|item| file(&item["url"], &item["mime"], &item["filename"]));
        let content: Vec<Value> = [plain(ATTACHED)].into_iter().chain(files).collect();
        out.push(json!({ "role": "user", "content": content }));
    }
    out
}

pub fn to_model(messages: &[Value], model: &Model, options: Options) -> Vec<Value> {
    let mut out = Vec::new();
    for message in messages {
        let parts = message["parts"].as_array().map_or(&[][..], Vec::as_slice);
        match text(&message["info"], "role") {
            "user" => {
                let content = user(parts, options);
                if !content.is_empty() {
                    out.push(json!({ "role": "user", "content": content }));
                }
            }
            "assistant" if !failed(&message["info"], parts) => {
                out.extend(assistant(message, parts, model, options));
            }
            _ => {}
        }
    }
    out
}

pub fn has_tool_calls(messages: &[Value]) -> bool {
    let parts = messages
        .iter()
        .filter_map(|message| message["content"].as_array());
    parts
        .flatten()
        .any(|part| matches!(text(part, "type"), "tool-call" | "tool-result"))
}

pub(super) fn options_of<'a>(part: &'a Value, provider: &str) -> Option<&'a Fields> {
    part["providerOptions"][provider].as_object()
}
