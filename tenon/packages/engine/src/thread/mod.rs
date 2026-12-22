pub mod messages;

use serde_json::{Map, Value};

use crate::sessions::Shape::*;
use crate::sessions::{accept, maybe, need, Shape, MESSAGE, PART, SESSION};

pub struct Definition {
    pub kind: &'static str,
    pub version: u32,
    shape: &'static Shape,
}

static ANY: Shape = Any;
static TEXT: Shape = Text;
static METADATA: Shape = Map(&ANY);

const ID: Shape = Prefixed("msg_");
const SESSION_ID: Shape = Prefixed("ses");
const HARNESS: Shape = Matches(is_slug);
const REASON: Shape = One(&["auto", "manual"]);
const PROVIDER_METADATA: Shape = Map(&METADATA);
const MODEL: Shape = Object(&[
    need("id", Text),
    need("providerID", Text),
    maybe("variant", Text),
]);
const SELECTION: Shape = Object(&[
    need("id", Text),
    maybe("reasoningEffort", Text),
    maybe("serviceTier", Text),
]);
const FAILURE: Shape = Object(&[need("type", One(&["unknown"])), need("message", Text)]);
const PROVIDER: Shape = Object(&[need("executed", Bool), maybe("metadata", PROVIDER_METADATA)]);
const TOKENS: Shape = Object(&[
    need("input", Number),
    need("output", Number),
    need("reasoning", Number),
    need(
        "cache",
        Object(&[need("read", Number), need("write", Number)]),
    ),
]);
const SOURCE: Shape = Object(&[
    need("start", Number),
    need("end", Number),
    need("text", Text),
]);
const CREATED: Shape = Object(&[need("created", Moment)]);
const SETTLED: Shape = Object(&[need("created", Moment), maybe("completed", Moment)]);

static CONTENT: Shape = Tagged(
    "type",
    &[
        ("text", Object(&[need("type", Text), need("text", Text)])),
        (
            "file",
            Object(&[
                need("type", Text),
                need("uri", Text),
                need("mime", Text),
                maybe("name", Text),
            ]),
        ),
    ],
);
static FILE: Shape = Object(&[
    need("uri", Text),
    need("mime", Text),
    maybe("name", Text),
    maybe("description", Text),
    maybe("source", SOURCE),
]);
static AGENT: Shape = Object(&[need("name", Text), maybe("source", SOURCE)]);
static DIFF: Shape = Object(&[
    need("path", Text),
    need("status", One(&["added", "modified", "deleted"])),
    need("additions", Natural),
    need("deletions", Natural),
    need("patch", Text),
]);
static FORMAT: Shape = Tagged(
    "type",
    &[
        ("text", Object(&[need("type", Text)])),
        (
            "json_schema",
            Object(&[
                need("type", Text),
                need("schema", Map(&ANY)),
                need("retryCount", Natural),
            ]),
        ),
    ],
);

pub static PROMPT: Shape = Object(PROMPT_FIELDS);
const PROMPT_FIELDS: &[crate::sessions::Field] = &[
    need("text", Text),
    maybe("files", List(&FILE)),
    maybe("agents", List(&AGENT)),
];

const TOOL_STATE: Shape = Tagged(
    "status",
    &[
        (
            "pending",
            Object(&[need("status", Text), need("input", Text)]),
        ),
        (
            "running",
            Object(&[
                need("status", Text),
                need("input", Map(&ANY)),
                need("structured", Map(&ANY)),
                need("content", List(&CONTENT)),
            ]),
        ),
        (
            "completed",
            Object(&[
                need("status", Text),
                need("input", Map(&ANY)),
                maybe("attachments", List(&FILE)),
                need("content", List(&CONTENT)),
                maybe("outputPaths", List(&TEXT)),
                need("structured", Map(&ANY)),
                maybe("result", Any),
            ]),
        ),
        (
            "error",
            Object(&[
                need("status", Text),
                need("input", Map(&ANY)),
                need("content", List(&CONTENT)),
                need("structured", Map(&ANY)),
                need("error", FAILURE),
                maybe("result", Any),
            ]),
        ),
    ],
);

static ASSISTANT_CONTENT: Shape = Tagged(
    "type",
    &[
        (
            "text",
            Object(&[need("type", Text), need("id", Text), need("text", Text)]),
        ),
        (
            "reasoning",
            Object(&[
                need("type", Text),
                need("id", Text),
                need("text", Text),
                maybe("providerMetadata", PROVIDER_METADATA),
                maybe("time", SETTLED),
            ]),
        ),
        (
            "tool",
            Object(&[
                need("type", Text),
                need("id", Text),
                need("name", Text),
                maybe(
                    "provider",
                    Object(&[
                        need("executed", Bool),
                        maybe("metadata", PROVIDER_METADATA),
                        maybe("resultMetadata", PROVIDER_METADATA),
                    ]),
                ),
                need("state", TOOL_STATE),
                need(
                    "time",
                    Object(&[
                        need("created", Moment),
                        maybe("ran", Moment),
                        maybe("completed", Moment),
                        maybe("pruned", Moment),
                    ]),
                ),
            ]),
        ),
    ],
);

macro_rules! message {
    ($time:expr, $($field:expr),* $(,)?) => {
        Object(&[need("id", ID), maybe("metadata", Map(&ANY)), need("time", $time), $($field),*])
    };
}

pub static THREAD_MESSAGE: Shape = Tagged(
    "type",
    &[
        (
            "agent-switched",
            message![CREATED, need("type", Text), need("agent", Text)],
        ),
        (
            "model-switched",
            message![CREATED, need("type", Text), need("model", MODEL)],
        ),
        (
            "user",
            message![
                CREATED,
                need("text", Text),
                maybe("files", List(&FILE)),
                maybe("agents", List(&AGENT)),
                need("type", Text),
            ],
        ),
        (
            "synthetic",
            message![
                CREATED,
                need("sessionID", SESSION_ID),
                need("text", Text),
                need("type", Text),
            ],
        ),
        (
            "system",
            message![CREATED, need("type", Text), need("text", Text)],
        ),
        (
            "shell",
            message![
                SETTLED,
                need("type", Text),
                need("callID", Text),
                need("command", Text),
                need("output", Text),
            ],
        ),
        (
            "assistant",
            message![
                SETTLED,
                need("type", Text),
                need("agent", Text),
                need("model", MODEL),
                maybe("harnessInstanceID", HARNESS),
                maybe("harnessModel", SELECTION),
                need("content", List(&ASSISTANT_CONTENT)),
                maybe(
                    "snapshot",
                    Object(&[
                        maybe("start", Text),
                        maybe("end", Text),
                        maybe("files", List(&TEXT)),
                    ]),
                ),
                maybe("finish", Text),
                maybe("cost", Number),
                maybe("contextWindow", Number),
                maybe("contextUsed", Number),
                maybe("tokens", TOKENS),
                maybe("error", FAILURE),
            ],
        ),
        (
            "compaction",
            Object(&[
                need("type", Text),
                need("reason", REASON),
                need("summary", Text),
                need("recent", Text),
                need("id", ID),
                maybe("metadata", Map(&ANY)),
                need("time", CREATED),
            ]),
        ),
    ],
);

macro_rules! next {
    ($kind:literal, $version:literal, $($field:expr),* $(,)?) => {
        Definition {
            kind: concat!("session.next.", $kind),
            version: $version,
            shape: &Object(&[
                need("timestamp", Moment),
                need("sessionID", SESSION_ID),
                $($field),*
            ]),
        }
    };
}

macro_rules! reply {
    ($kind:literal, $version:literal, $($field:expr),* $(,)?) => {
        next!($kind, $version, need("assistantMessageID", ID), $($field),*)
    };
}

macro_rules! legacy {
    ($kind:literal, $($field:expr),* $(,)?) => {
        Definition {
            kind: $kind,
            version: 1,
            shape: &Object(&[need("sessionID", SESSION_ID), $($field),*]),
        }
    };
}

static DEFINITIONS: &[Definition] = &[
    legacy!("session.created", need("info", Any)),
    legacy!("session.updated", need("info", Any)),
    legacy!("session.deleted", need("info", Any)),
    legacy!("message.updated", need("info", Any)),
    legacy!("message.removed", need("messageID", Prefixed("msg"))),
    legacy!(
        "message.part.updated",
        need("part", Any),
        need("time", Number)
    ),
    legacy!(
        "message.part.removed",
        need("messageID", Prefixed("msg")),
        need("partID", Prefixed("prt")),
    ),
    next!(
        "agent.switched",
        1,
        need("messageID", ID),
        need("agent", Text)
    ),
    next!(
        "model.switched",
        1,
        need("messageID", ID),
        need("model", MODEL)
    ),
    next!(
        "harness.continuation.set",
        1,
        need("instanceID", HARNESS),
        need("continuation", Text),
        maybe("lastSeenMessageID", Text),
        maybe("revision", Number),
    ),
    next!(
        "harness.switched",
        1,
        need("instanceID", HARNESS),
        maybe("model", SELECTION),
    ),
    next!(
        "moved",
        1,
        need(
            "location",
            Object(&[
                need("directory", Text),
                maybe("workspaceID", Prefixed("wrk")),
            ])
        ),
        maybe("subdirectory", Text),
    ),
    next!(
        "prompted",
        1,
        need("messageID", ID),
        need("prompt", Object(PROMPT_FIELDS)),
        need("delivery", One(&["steer", "queue"])),
    ),
    next!(
        "prompt.admitted",
        1,
        need("messageID", ID),
        need("prompt", Object(PROMPT_FIELDS)),
        need("delivery", One(&["steer", "queue"])),
    ),
    next!("prompt.withdrawn", 1, need("messageID", ID)),
    next!("prompt.steered", 1, need("messageID", ID)),
    next!("message.imported", 1, need("message", Any)),
    next!(
        "context.updated",
        1,
        need("messageID", ID),
        need("text", Text)
    ),
    next!("synthetic", 1, need("messageID", ID), need("text", Text)),
    next!(
        "shell.started",
        1,
        need("messageID", ID),
        need("callID", Text),
        need("command", Text),
    ),
    next!("shell.ended", 1, need("callID", Text), need("output", Text)),
    reply!(
        "step.started",
        1,
        need("agent", Text),
        need("model", MODEL),
        maybe("harnessInstanceID", HARNESS),
        maybe("harnessModel", SELECTION),
        maybe("snapshot", Text),
    ),
    reply!(
        "step.ended",
        2,
        need("finish", Text),
        need("cost", Number),
        maybe("contextWindow", Number),
        maybe("contextUsed", Number),
        need("tokens", TOKENS),
        maybe("snapshot", Text),
        maybe("files", List(&TEXT)),
    ),
    reply!("step.failed", 2, need("error", FAILURE)),
    reply!("text.started", 1, need("textID", Text)),
    reply!("text.ended", 1, need("textID", Text), need("text", Text)),
    reply!(
        "reasoning.started",
        1,
        need("reasoningID", Text),
        maybe("providerMetadata", PROVIDER_METADATA),
    ),
    reply!(
        "reasoning.ended",
        1,
        need("reasoningID", Text),
        need("text", Text),
        maybe("providerMetadata", PROVIDER_METADATA),
    ),
    reply!(
        "tool.input.started",
        1,
        need("callID", Text),
        need("name", Text)
    ),
    reply!(
        "tool.input.ended",
        1,
        need("callID", Text),
        need("text", Text)
    ),
    reply!(
        "tool.called",
        1,
        need("callID", Text),
        need("tool", Text),
        need("input", Map(&ANY)),
        need("provider", PROVIDER),
    ),
    reply!(
        "tool.progress",
        1,
        need("callID", Text),
        need("structured", Map(&ANY)),
        need("content", List(&CONTENT)),
    ),
    reply!(
        "tool.success",
        1,
        need("callID", Text),
        need("structured", Map(&ANY)),
        need("content", List(&CONTENT)),
        maybe("outputPaths", List(&TEXT)),
        maybe("result", Any),
        need("provider", PROVIDER),
    ),
    reply!(
        "tool.failed",
        1,
        need("callID", Text),
        need("error", FAILURE),
        maybe("result", Any),
        need("provider", PROVIDER),
    ),
    reply!(
        "tool.background",
        1,
        need("callID", Text),
        need("state", One(&["running", "completed", "failed", "stopped"])),
        maybe("exit", Number),
    ),
    next!(
        "retried",
        1,
        need("attempt", Number),
        need(
            "error",
            Object(&[
                need("message", Text),
                maybe("statusCode", Number),
                need("isRetryable", Bool),
                maybe("responseHeaders", Map(&TEXT)),
                maybe("responseBody", Text),
                maybe("metadata", Map(&TEXT)),
            ])
        ),
    ),
    next!(
        "compaction.started",
        1,
        need("messageID", ID),
        need("reason", REASON)
    ),
    next!(
        "compaction.ended",
        1,
        need("messageID", ID),
        need("reason", REASON),
        need("text", Text),
        need("recent", Text),
    ),
    next!(
        "revert.staged",
        1,
        need(
            "revert",
            Object(&[
                need("messageID", ID),
                maybe("partID", Text),
                maybe("snapshot", Text),
                maybe("diff", Text),
                maybe("files", List(&DIFF)),
            ])
        ),
    ),
    next!("revert.cleared", 1,),
    next!("revert.committed", 1, need("messageID", ID)),
];

fn is_slug(text: &str) -> bool {
    text.len() <= 64
        && text.starts_with(|letter: char| letter.is_ascii_alphabetic())
        && text
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || byte == b'_' || byte == b'-')
}

pub fn latest(kind: &str) -> Option<&'static Definition> {
    DEFINITIONS
        .iter()
        .find(|definition| definition.kind == kind)
}

pub fn stored(kind: &str) -> Option<&'static Definition> {
    let (kind, version) = kind.rsplit_once('.')?;
    latest(kind).filter(|definition| definition.version.to_string() == version)
}

fn accept_message_info(mut info: Value) -> Option<Value> {
    let format = match info.get("role").and_then(Value::as_str) {
        Some("user") => info.as_object_mut()?.shift_remove("format"),
        _ => None,
    };
    let info = accept(info, &MESSAGE)?;
    let Some(mut format) = format else {
        return Some(info);
    };
    if format["type"] == "json_schema" {
        let fields = format.as_object_mut()?;
        fields.entry("retryCount").or_insert(2.into());
    }
    let format = accept(format, &FORMAT)?;
    let mut placed = Map::new();
    for (key, value) in info.as_object()?.clone() {
        let after = key == "time";
        placed.insert(key, value);
        if after {
            placed.insert("format".into(), format.clone());
        }
    }
    Some(Value::Object(placed))
}

impl Definition {
    pub fn versioned(&self) -> String {
        format!("{}.{}", self.kind, self.version)
    }

    pub fn accept(&self, data: Value) -> Option<Map<String, Value>> {
        let Value::Object(mut data) = accept(data, self.shape)? else {
            return None;
        };
        let field = match self.kind {
            "message.part.updated" => "part",
            "session.next.message.imported" => "message",
            _ => "info",
        };
        if let Some(value) = data.get_mut(field) {
            *value = match self.kind {
                "message.part.updated" => accept(value.take(), &PART)?,
                "session.next.message.imported" => accept(value.take(), &THREAD_MESSAGE)?,
                "message.updated" => accept_message_info(value.take())?,
                _ => accept(value.take(), &SESSION)?,
            };
        }
        Some(data)
    }
}

pub fn accept_message(message: Value) -> Option<Value> {
    accept(message, &THREAD_MESSAGE)
}

pub fn accept_prompt(prompt: Value) -> Option<Value> {
    accept(prompt, &PROMPT)
}
