use serde_json::{json, Map, Value};

type Data = Map<String, Value>;

#[derive(Debug, PartialEq, Eq)]
pub enum Target<'a> {
    CurrentAssistant,
    Assistant(&'a str),
    Shell(&'a str),
}

fn text<'a>(data: &'a Data, key: &str) -> &'a str {
    data.get(key).and_then(Value::as_str).unwrap_or_default()
}

fn event(kind: &str) -> &str {
    kind.strip_prefix("session.next.").unwrap_or_default()
}

fn object(entries: Vec<(&str, Option<Value>)>) -> Value {
    Value::Object(
        entries
            .into_iter()
            .filter_map(|(key, value)| Some((key.to_owned(), value?)))
            .collect(),
    )
}

pub fn created(kind: &str, data: &Data, metadata: Option<&Data>) -> Option<Value> {
    let get = |key: &str| data.get(key).cloned();
    let shared = |name: &str, id: &str| {
        vec![
            ("id", get(id)),
            ("type", Some(name.into())),
            ("time", Some(json!({ "created": data["timestamp"] }))),
        ]
    };
    let metadata = metadata.cloned().map(Value::Object);
    let (mut entries, own) = match event(kind) {
        "message.imported" => return get("message"),
        "agent.switched" => (
            shared("agent-switched", "messageID"),
            vec![("metadata", metadata), ("agent", get("agent"))],
        ),
        "model.switched" => (
            shared("model-switched", "messageID"),
            vec![("metadata", metadata), ("model", get("model"))],
        ),
        "prompted" => {
            let prompt = &data["prompt"];
            (
                shared("user", "messageID"),
                vec![
                    ("metadata", metadata),
                    ("text", prompt.get("text").cloned()),
                    ("files", prompt.get("files").cloned()),
                    ("agents", prompt.get("agents").cloned()),
                ],
            )
        }
        "context.updated" => (shared("system", "messageID"), vec![("text", get("text"))]),
        "synthetic" => (
            shared("synthetic", "messageID"),
            vec![("sessionID", get("sessionID")), ("text", get("text"))],
        ),
        "shell.started" => (
            shared("shell", "messageID"),
            vec![
                ("metadata", metadata),
                ("callID", get("callID")),
                ("command", get("command")),
                ("output", Some("".into())),
            ],
        ),
        "step.started" => (
            shared("assistant", "assistantMessageID"),
            vec![
                ("agent", get("agent")),
                ("model", get("model")),
                ("harnessInstanceID", get("harnessInstanceID")),
                ("harnessModel", get("harnessModel")),
                ("content", Some(json!([]))),
                (
                    "snapshot",
                    get("snapshot")
                        .filter(|start| start != "")
                        .map(|start| json!({ "start": start })),
                ),
            ],
        ),
        "compaction.ended" => (
            shared("compaction", "messageID"),
            vec![
                ("metadata", metadata),
                ("reason", get("reason")),
                ("summary", get("text")),
                ("recent", get("recent")),
            ],
        ),
        _ => return None,
    };
    entries.extend(own);
    Some(object(entries))
}

pub fn target<'a>(kind: &str, data: &'a Data) -> Option<Target<'a>> {
    match event(kind) {
        "step.started" => Some(Target::CurrentAssistant),
        "shell.ended" => Some(Target::Shell(text(data, "callID"))),
        "step.ended" | "step.failed" | "text.started" | "text.ended" | "tool.input.started"
        | "tool.input.ended" | "tool.called" | "tool.progress" | "tool.success" | "tool.failed"
        | "tool.background" | "reasoning.started" | "reasoning.ended" => {
            Some(Target::Assistant(text(data, "assistantMessageID")))
        }
        _ => None,
    }
}

fn latest<'a>(message: &'a mut Data, kind: &str, id: &str) -> Option<&'a mut Data> {
    message
        .get_mut("content")?
        .as_array_mut()?
        .iter_mut()
        .rev()
        .find(|item| item["type"] == kind && item["id"] == id)?
        .as_object_mut()
}

fn push(message: &mut Data, item: Value) {
    if let Some(content) = message.get_mut("content").and_then(Value::as_array_mut) {
        content.push(item);
    }
}

fn status(tool: &Data) -> &str {
    tool["state"]["status"].as_str().unwrap_or_default()
}

fn settled_provider(tool: &Data, reported: &Value, result: Option<Value>) -> Value {
    let before = tool.get("provider");
    let executed =
        |provider: Option<&Value>| provider.is_some_and(|value| value["executed"] == true);
    object(vec![
        (
            "executed",
            Some((executed(Some(reported)) || executed(before)).into()),
        ),
        (
            "metadata",
            before.and_then(|value| value.get("metadata")).cloned(),
        ),
        ("resultMetadata", result),
    ])
}

fn result_metadata(tool: &Data) -> Option<&Value> {
    tool.get("provider")?.get("resultMetadata")
}

fn keep_ended_background(next: Option<Value>, before: Option<&Value>) -> Option<Value> {
    let ended = before.and_then(|value| value.get("background"));
    match ended {
        Some(ended) if ended["state"] != "running" => {
            let mut next = next.unwrap_or_else(|| json!({}));
            next["background"] = ended.clone();
            Some(next)
        }
        _ => next,
    }
}

fn update_tool(kind: &str, data: &Data, tool: &mut Data) {
    let get = |key: &str| data.get(key).cloned();
    match (kind, status(tool)) {
        ("tool.input.ended", "pending") => tool["state"]["input"] = data["text"].clone(),
        ("tool.called", _) => {
            tool.insert("provider".into(), data["provider"].clone());
            tool["time"]["ran"] = data["timestamp"].clone();
            tool["state"] = json!({
                "status": "running",
                "input": data["input"],
                "structured": {},
                "content": [],
            });
        }
        ("tool.progress", "running") => {
            tool["state"]["structured"] = data["structured"].clone();
            tool["state"]["content"] = data["content"].clone();
        }
        ("tool.success", "running") => {
            let reported = &data["provider"];
            let result =
                keep_ended_background(reported.get("metadata").cloned(), result_metadata(tool));
            let provider = settled_provider(tool, reported, result);
            tool.insert("provider".into(), provider);
            tool["time"]["completed"] = data["timestamp"].clone();
            tool["state"] = object(vec![
                ("status", Some("completed".into())),
                ("input", tool["state"].get("input").cloned()),
                ("structured", get("structured")),
                ("content", get("content")),
                ("outputPaths", get("outputPaths").or(Some(json!([])))),
                ("result", get("result")),
            ]);
        }
        ("tool.failed", before @ ("pending" | "running")) => {
            let running = before == "running";
            let reported = &data["provider"];
            let provider = settled_provider(tool, reported, reported.get("metadata").cloned());
            tool.insert("provider".into(), provider);
            tool["time"]["completed"] = data["timestamp"].clone();
            let kept = |key: &str, empty: Value| {
                if running {
                    tool["state"].get(key).cloned()
                } else {
                    Some(empty)
                }
            };
            tool["state"] = object(vec![
                ("status", Some("error".into())),
                ("error", get("error")),
                ("input", kept("input", json!({}))),
                ("structured", kept("structured", json!({}))),
                ("content", kept("content", json!([]))),
                ("result", get("result")),
            ]);
        }
        ("tool.background", _) => {
            let mut result = result_metadata(tool).cloned().unwrap_or_else(|| json!({}));
            result["background"] = object(vec![("state", get("state")), ("exit", get("exit"))]);
            let provider = settled_provider(tool, &Value::Null, Some(result));
            tool.insert("provider".into(), provider);
        }
        _ => {}
    }
}

fn end_step(data: &Data, message: &mut Data) {
    message["time"]["completed"] = data["timestamp"].clone();
    for key in ["finish", "cost", "contextWindow", "contextUsed", "tokens"] {
        if let Some(value) = data.get(key) {
            message.insert(key.into(), value.clone());
        }
    }
    let files = data.get("files");
    if text(data, "snapshot").is_empty() && files.is_none() {
        return;
    }
    let start = message
        .get("snapshot")
        .and_then(|snapshot| snapshot.get("start"))
        .cloned();
    let snapshot = object(vec![
        ("start", start),
        ("end", data.get("snapshot").cloned()),
        ("files", files.cloned()),
    ]);
    message.insert("snapshot".into(), snapshot);
}

pub fn update(kind: &str, data: &Data, message: &mut Data) {
    let kind = event(kind);
    let now = &data["timestamp"];
    match kind {
        "step.started" => message["time"]["completed"] = now.clone(),
        "shell.ended" => {
            message["output"] = data["output"].clone();
            message["time"]["completed"] = now.clone();
        }
        "step.ended" => end_step(data, message),
        "step.failed" => {
            message["time"]["completed"] = now.clone();
            message.insert("finish".into(), "error".into());
            message.insert("error".into(), data["error"].clone());
        }
        "text.started" => push(
            message,
            json!({ "type": "text", "id": data["textID"], "text": "" }),
        ),
        "text.ended" => {
            if let Some(item) = latest(message, "text", text(data, "textID")) {
                item["text"] = data["text"].clone();
            }
        }
        "reasoning.started" => push(
            message,
            object(vec![
                ("type", Some("reasoning".into())),
                ("id", data.get("reasoningID").cloned()),
                ("text", Some("".into())),
                ("providerMetadata", data.get("providerMetadata").cloned()),
                ("time", Some(json!({ "created": now }))),
            ]),
        ),
        "reasoning.ended" => {
            if let Some(item) = latest(message, "reasoning", text(data, "reasoningID")) {
                let created = item.get("time").and_then(|time| time.get("created"));
                let time = json!({ "created": created.unwrap_or(now), "completed": now });
                item["text"] = data["text"].clone();
                item.insert("time".into(), time);
                if let Some(metadata) = data.get("providerMetadata") {
                    item.insert("providerMetadata".into(), metadata.clone());
                }
            }
        }
        "tool.input.started" => push(
            message,
            json!({
                "type": "tool",
                "id": data["callID"],
                "name": data["name"],
                "time": { "created": now },
                "state": { "status": "pending", "input": "" },
            }),
        ),
        _ => {
            if let Some(tool) = latest(message, "tool", text(data, "callID")) {
                update_tool(kind, data, tool);
            }
        }
    }
}
