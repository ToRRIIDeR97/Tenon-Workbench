use serde::de::{Deserializer, Error, IgnoredAny, MapAccess, Visitor};
use serde_json::{Map, Value};

use crate::json::{js_number, write_string};

const SAFE_INTEGER: f64 = 9_007_199_254_740_991.0;
const LAST_MOMENT: f64 = 8_640_000_000_000_000.0;
const OWN_KEYS: [&str; 3] = ["id", "sessionID", "messageID"];

pub enum Shape {
    Any,
    Bool,
    Number,
    Positive,
    Natural,
    Text,
    Prefixed(&'static str),
    Matches(fn(&str) -> bool),
    Moment,
    One(&'static [&'static str]),
    Nullable(&'static Shape),
    First(&'static [Shape]),
    Map(&'static Shape),
    List(&'static Shape),
    Object(&'static [Field]),
    Tagged(&'static str, &'static [(&'static str, Shape)]),
}

pub struct Field(&'static str, bool, Shape);

impl Field {
    pub fn name(&self) -> &'static str {
        self.0
    }
}

pub const fn need(name: &'static str, shape: Shape) -> Field {
    Field(name, true, shape)
}

pub const fn maybe(name: &'static str, shape: Shape) -> Field {
    Field(name, false, shape)
}

use Shape::*;

static ANY: Shape = Any;
static BOOL: Shape = Bool;
static TEXT: Shape = Text;
static DIFF: Shape = Object(&[
    maybe("file", Text),
    maybe("patch", Text),
    need("additions", Number),
    need("deletions", Number),
    maybe("status", One(&["added", "deleted", "modified"])),
]);
static FILE: Shape = Object(FILE_FIELDS);
static RULE: Shape = Object(&[
    need("permission", Text),
    need("pattern", Text),
    need("action", One(&["allow", "deny", "ask"])),
]);

const MESSAGE_ID: Shape = Prefixed("msg");
const SESSION_ID: Shape = Prefixed("ses");
const PART_ID: Shape = Prefixed("prt");
const SPAN: Shape = Object(&[need("start", Natural), maybe("end", Natural)]);
const SOURCE_TEXT: Shape = Object(&[
    need("value", Text),
    need("start", Number),
    need("end", Number),
]);
const POSITION: Shape = Object(&[need("line", Natural), need("character", Natural)]);
const API_ERROR: Shape = Object(&[
    need("message", Text),
    maybe("statusCode", Natural),
    need("isRetryable", Bool),
    maybe("responseHeaders", Map(&TEXT)),
    maybe("responseBody", Text),
    maybe("metadata", Map(&TEXT)),
]);
const TOKENS: Shape = Object(&[
    maybe("total", Number),
    need("input", Number),
    need("output", Number),
    need("reasoning", Number),
    need("cache", CACHE),
]);
const CACHE: Shape = Object(&[need("read", Number), need("write", Number)]);
const FILE_FIELDS: &[Field] = &[
    need("id", PART_ID),
    need("sessionID", SESSION_ID),
    need("messageID", MESSAGE_ID),
    need("type", One(&["file"])),
    need("mime", Text),
    maybe("filename", Text),
    need("url", Text),
    maybe(
        "source",
        Tagged(
            "type",
            &[
                (
                    "file",
                    Object(&[
                        need("text", SOURCE_TEXT),
                        need("type", Text),
                        need("path", Text),
                    ]),
                ),
                (
                    "symbol",
                    Object(&[
                        need("text", SOURCE_TEXT),
                        need("type", Text),
                        need("path", Text),
                        need(
                            "range",
                            Object(&[need("start", POSITION), need("end", POSITION)]),
                        ),
                        need("name", Text),
                        need("kind", Natural),
                    ]),
                ),
                (
                    "resource",
                    Object(&[
                        need("text", SOURCE_TEXT),
                        need("type", Text),
                        need("clientName", Text),
                        need("uri", Text),
                    ]),
                ),
            ],
        ),
    ),
];

macro_rules! part {
    ($($field:expr),* $(,)?) => {
        Object(&[
            need("id", PART_ID),
            need("sessionID", SESSION_ID),
            need("messageID", MESSAGE_ID),
            need("type", Text),
            $($field),*
        ])
    };
}

macro_rules! failure {
    ($data:expr) => {
        Object(&[need("name", Text), need("data", $data)])
    };
}

pub static PART: Shape = Tagged(
    "type",
    &[
        (
            "text",
            part![
                need("text", Text),
                maybe("synthetic", Bool),
                maybe("ignored", Bool),
                maybe("time", SPAN),
                maybe("metadata", Map(&ANY)),
            ],
        ),
        (
            "subtask",
            part![
                need("prompt", Text),
                need("description", Text),
                need("agent", Text),
                maybe(
                    "model",
                    Object(&[need("providerID", Text), need("modelID", Text)])
                ),
                maybe("command", Text),
            ],
        ),
        (
            "reasoning",
            part![
                need("text", Text),
                maybe("metadata", Map(&ANY)),
                need("time", SPAN),
            ],
        ),
        ("file", Object(FILE_FIELDS)),
        (
            "tool",
            part![
                need("callID", Text),
                need("tool", Text),
                need("state", TOOL_STATE),
                maybe("metadata", Map(&ANY)),
            ],
        ),
        ("step-start", part![maybe("snapshot", Text)]),
        (
            "step-finish",
            part![
                need("reason", Text),
                maybe("snapshot", Text),
                need("cost", Number),
                need("tokens", TOKENS),
            ],
        ),
        ("snapshot", part![need("snapshot", Text)]),
        (
            "patch",
            part![need("hash", Text), need("files", List(&TEXT))],
        ),
        (
            "agent",
            part![
                need("name", Text),
                maybe(
                    "source",
                    Object(&[
                        need("value", Text),
                        need("start", Natural),
                        need("end", Natural)
                    ])
                ),
            ],
        ),
        (
            "retry",
            part![
                need("attempt", Natural),
                need(
                    "error",
                    Object(&[need("name", One(&["APIError"])), need("data", API_ERROR)])
                ),
                need("time", Object(&[need("created", Natural)])),
            ],
        ),
        (
            "compaction",
            part![
                need("auto", Bool),
                maybe("overflow", Bool),
                maybe("tail_start_id", MESSAGE_ID),
            ],
        ),
    ],
);

const TOOL_STATE: Shape = Tagged(
    "status",
    &[
        (
            "pending",
            Object(&[
                need("status", Text),
                need("input", Map(&ANY)),
                need("raw", Text),
            ]),
        ),
        (
            "running",
            Object(&[
                need("status", Text),
                need("input", Map(&ANY)),
                maybe("title", Text),
                maybe("metadata", Map(&ANY)),
                need("time", Object(&[need("start", Natural)])),
            ]),
        ),
        (
            "completed",
            Object(&[
                need("status", Text),
                need("input", Map(&ANY)),
                need("output", Text),
                need("title", Text),
                need("metadata", Map(&ANY)),
                need(
                    "time",
                    Object(&[
                        need("start", Natural),
                        need("end", Natural),
                        maybe("compacted", Natural),
                    ]),
                ),
                maybe("attachments", List(&FILE)),
            ]),
        ),
        (
            "error",
            Object(&[
                need("status", Text),
                need("input", Map(&ANY)),
                need("error", Text),
                maybe("metadata", Map(&ANY)),
                need(
                    "time",
                    Object(&[need("start", Natural), need("end", Natural)]),
                ),
            ]),
        ),
    ],
);

pub static MESSAGE: Shape = Tagged(
    "role",
    &[
        (
            "user",
            Object(&[
                need("id", MESSAGE_ID),
                need("sessionID", SESSION_ID),
                need("role", Text),
                need("time", Object(&[need("created", Positive)])),
                maybe("format", One(&[])),
                maybe(
                    "summary",
                    Object(&[
                        maybe("title", Text),
                        maybe("body", Text),
                        need("diffs", List(&DIFF)),
                    ]),
                ),
                need("agent", Text),
                need(
                    "model",
                    Object(&[
                        need("providerID", Text),
                        need("modelID", Text),
                        maybe("variant", Text),
                    ]),
                ),
                maybe("system", Text),
                maybe("tools", Map(&BOOL)),
            ]),
        ),
        (
            "assistant",
            Object(&[
                need("id", MESSAGE_ID),
                need("sessionID", SESSION_ID),
                need("role", Text),
                need(
                    "time",
                    Object(&[need("created", Natural), maybe("completed", Natural)]),
                ),
                maybe("error", FAILURE),
                need("parentID", MESSAGE_ID),
                need("modelID", Text),
                need("providerID", Text),
                need("mode", Text),
                need("agent", Text),
                need("path", Object(&[need("cwd", Text), need("root", Text)])),
                maybe("summary", Bool),
                need("cost", Number),
                need("tokens", TOKENS),
                maybe("structured", Any),
                maybe("variant", Text),
                maybe("finish", Text),
            ]),
        ),
    ],
);

const FAILURE: Shape = Tagged(
    "name",
    &[
        (
            "ProviderAuthError",
            failure!(Object(&[need("providerID", Text), need("message", Text)])),
        ),
        (
            "UnknownError",
            failure!(Object(&[need("message", Text), maybe("ref", Text)])),
        ),
        ("MessageOutputLengthError", failure!(Map(&ANY))),
        (
            "MessageAbortedError",
            failure!(Object(&[need("message", Text)])),
        ),
        (
            "StructuredOutputError",
            failure!(Object(&[need("message", Text), need("retries", Natural)])),
        ),
        (
            "ContextOverflowError",
            failure!(Object(&[
                need("message", Text),
                maybe("responseBody", Text)
            ])),
        ),
        (
            "ContentFilterError",
            failure!(Object(&[need("message", Text)])),
        ),
        ("APIError", failure!(API_ERROR)),
    ],
);

pub static SESSION: Shape = Object(&[
    need("id", SESSION_ID),
    need("slug", Text),
    need("projectID", Text),
    maybe("workspaceID", Prefixed("wrk")),
    need("directory", Text),
    maybe("path", Text),
    maybe("parentID", SESSION_ID),
    maybe(
        "summary",
        Object(&[
            need("additions", Number),
            need("deletions", Number),
            need("files", Number),
            maybe("diffs", List(&DIFF)),
        ]),
    ),
    maybe("cost", Number),
    maybe(
        "tokens",
        Object(&[
            need("input", Number),
            need("output", Number),
            need("reasoning", Number),
            need("cache", CACHE),
        ]),
    ),
    maybe("share", Object(&[need("url", Text)])),
    need("title", Text),
    maybe("agent", Text),
    maybe(
        "model",
        Object(&[
            need("id", Text),
            need("providerID", Text),
            maybe("variant", Text),
        ]),
    ),
    need("version", Text),
    maybe("metadata", Map(&ANY)),
    need(
        "time",
        Object(&[
            need("created", Natural),
            need("updated", Natural),
            maybe("compacting", Natural),
            maybe("archived", Number),
        ]),
    ),
    maybe("permission", List(&RULE)),
    maybe(
        "revert",
        Object(&[
            need("messageID", MESSAGE_ID),
            maybe("partID", PART_ID),
            maybe("snapshot", Text),
            maybe("diff", Text),
        ]),
    ),
]);

pub static HARNESS_MODEL: Shape = Object(&[
    need("id", Text),
    maybe("reasoningEffort", Text),
    maybe("serviceTier", Text),
]);

pub static ORIGIN: Shape = Object(&[
    need("sessionID", Text),
    need("commandCentre", Bool),
    maybe("handOff", Bool),
    maybe("lead", Bool),
]);

static CHANGE: Shape = Object(&[
    need("path", Text),
    need("status", One(&["added", "modified", "deleted"])),
    need("additions", Natural),
    need("deletions", Natural),
    need("patch", Text),
]);

pub static SUMMARY: Shape = Object(&[
    need("id", SESSION_ID),
    maybe("parentID", SESSION_ID),
    need("projectID", Text),
    need("harnessInstanceID", Text),
    maybe("harnessModel", Any),
    maybe("harnessRevision", Number),
    maybe("origin", Any),
    maybe("agent", Text),
    maybe(
        "model",
        Object(&[
            need("id", Text),
            need("providerID", Text),
            maybe("variant", Text),
        ]),
    ),
    need("cost", Number),
    need(
        "tokens",
        Object(&[
            need("input", Number),
            need("output", Number),
            need("reasoning", Number),
            need("cache", CACHE),
        ]),
    ),
    need(
        "time",
        Object(&[
            need("created", Natural),
            need("updated", Natural),
            maybe("archived", Natural),
            maybe("pinned", Natural),
        ]),
    ),
    need("title", Text),
    need(
        "location",
        Object(&[
            need("directory", Text),
            maybe("workspaceID", Prefixed("wrk")),
        ]),
    ),
    maybe("subpath", Text),
    maybe(
        "revert",
        Object(&[
            need("messageID", MESSAGE_ID),
            maybe("partID", Text),
            maybe("snapshot", Text),
            maybe("diff", Text),
            maybe("files", List(&CHANGE)),
        ]),
    ),
]);

pub fn conform(value: Value, shape: &Shape) -> Option<Value> {
    let valid = match (shape, value) {
        (Nullable(_), Value::Null) => Value::Null,
        (Nullable(shape), value) => return conform(value, shape),
        (First(shapes), value) => {
            return shapes
                .iter()
                .find_map(|shape| conform(value.clone(), shape))
        }
        (List(shape), Value::Array(items)) => Value::Array(
            items
                .into_iter()
                .map(|item| conform(item, shape))
                .collect::<Option<_>>()?,
        ),
        (Object(fields), Value::Object(mut map)) => {
            let mut kept = serde_json::Map::new();
            for Field(name, required, shape) in *fields {
                match map.get_mut(*name).map(Value::take) {
                    Some(value) => {
                        kept.insert((*name).to_owned(), conform(value, shape)?);
                    }
                    None if *required => return None,
                    None => {}
                }
            }
            Value::Object(kept)
        }
        (Any, value) => value,
        (Text, value @ Value::String(_))
        | (Number, value @ Value::Number(_))
        | (Bool, value @ Value::Bool(_)) => value,
        (Text | Number | Bool | List(_) | Object(_), _) => return None,
        (shape, value) => return shaped(&value, shape),
    };
    Some(valid)
}

pub fn accept(value: Value, shape: &Shape) -> Option<Value> {
    Some(match (shape, value) {
        (Any, value) => value,
        (Map(shape), Value::Object(map)) => Value::Object(
            map.into_iter()
                .map(|(key, value)| Some((key, accept(value, shape)?)))
                .collect::<Option<_>>()?,
        ),
        (List(shape), Value::Array(items)) => Value::Array(
            items
                .into_iter()
                .map(|item| accept(item, shape))
                .collect::<Option<_>>()?,
        ),
        (Tagged(tag, options), value @ Value::Object(_)) => {
            let found = value.get(tag)?.as_str()?;
            let (_, shape) = options.iter().find(|(name, _)| *name == found)?;
            accept(value, shape)?
        }
        (Object(fields), Value::Object(mut map)) => {
            let mut kept = serde_json::Map::new();
            for Field(name, required, shape) in *fields {
                match map.get_mut(*name).map(Value::take) {
                    Some(value) => {
                        kept.insert((*name).to_owned(), accept(value, shape)?);
                    }
                    None if *required => return None,
                    None => {}
                }
            }
            Value::Object(kept)
        }
        (shape, value) => conform(value, shape)?,
    })
}

pub fn shaped(value: &Value, shape: &Shape) -> Option<Value> {
    let mut out = Vec::new();
    encode(&mut out, value, shape)?;
    serde_json::from_slice(&out).ok()
}

fn write_list<T>(
    out: &mut Vec<u8>,
    ends: [u8; 2],
    items: impl Iterator<Item = T>,
    mut write: impl FnMut(&mut Vec<u8>, T) -> Option<()>,
) -> Option<()> {
    out.push(ends[0]);
    for (index, item) in items.enumerate() {
        if index > 0 {
            out.push(b',');
        }
        write(out, item)?;
    }
    out.push(ends[1]);
    Some(())
}

pub(crate) fn array_index(key: &str) -> Option<u32> {
    let index = key.parse::<u32>().ok()?;
    (index != u32::MAX && index.to_string() == key).then_some(index)
}

fn write_map(
    out: &mut Vec<u8>,
    map: &Map<String, Value>,
    write: impl Fn(&mut Vec<u8>, &Value) -> Option<()>,
) -> Option<()> {
    if map.contains_key("__proto__") {
        return None;
    }
    let mut entries: Vec<_> = map.iter().collect();
    entries.sort_by_key(|(key, _)| array_index(key).map_or(u64::MAX, u64::from));
    write_list(out, *b"{}", entries.into_iter(), |out, (key, value)| {
        write_string(out, key);
        out.push(b':');
        write(out, value)
    })
}

pub fn write_value(out: &mut Vec<u8>, value: &Value) -> Option<()> {
    match value {
        Value::Null => out.extend_from_slice(b"null"),
        Value::Bool(flag) => out.extend_from_slice(if *flag { b"true" } else { b"false" }),
        Value::Number(number) => {
            out.extend_from_slice(js_number(number.as_f64()?).as_bytes());
        }
        Value::String(text) => write_string(out, text),
        Value::Array(items) => write_list(out, *b"[]", items.iter(), write_value)?,
        Value::Object(map) => write_map(out, map, write_value)?,
    }
    Some(())
}

pub fn encode(out: &mut Vec<u8>, value: &Value, shape: &Shape) -> Option<()> {
    let valid = match shape {
        Any => true,
        Bool => value.is_boolean(),
        Text => value.is_string(),
        Prefixed(prefix) => value.as_str()?.starts_with(prefix),
        Matches(accepts) => accepts(value.as_str()?),
        Moment => {
            let time = value.as_f64().filter(|time| time.abs() <= LAST_MOMENT)?;
            out.extend_from_slice(js_number(time.trunc()).as_bytes());
            return Some(());
        }
        One(options) => options.contains(&value.as_str()?),
        Number => value.is_number(),
        Nullable(_) if value.is_null() => true,
        Nullable(shape) => return encode(out, value, shape),
        First(shapes) => {
            let found = shapes
                .iter()
                .find_map(|shape| conform(value.clone(), shape))?;
            return write_value(out, &found);
        }
        Positive => value.as_f64()? >= 0.0,
        Natural => {
            let number = value.as_f64()?;
            number >= 0.0 && number.fract() == 0.0 && number <= SAFE_INTEGER
        }
        Map(shape) => {
            return write_map(out, value.as_object()?, |out, value| {
                encode(out, value, shape)
            })
        }
        List(shape) => {
            return write_list(out, *b"[]", value.as_array()?.iter(), |out, value| {
                encode(out, value, shape)
            })
        }
        Tagged(tag, options) => {
            let found = value.as_object()?.get(*tag)?.as_str()?;
            let (_, shape) = options.iter().find(|(name, _)| *name == found)?;
            return encode(out, value, shape);
        }
        Object(fields) => {
            let map = value.as_object()?;
            let missing = |field: &&Field| field.1 && !map.contains_key(field.0);
            if fields.iter().any(|field| missing(&field)) {
                return None;
            }
            let present = fields
                .iter()
                .filter_map(|field| Some((field, map.get(field.0)?)));
            return write_list(
                out,
                *b"{}",
                present,
                |out, (Field(name, _, shape), value)| {
                    write_string(out, name);
                    out.push(b':');
                    encode(out, value, shape)
                },
            );
        }
    };
    valid.then(|| write_value(out, value))?
}

pub fn row(out: &mut Vec<u8>, data: &str, ids: &[(&str, &str)], shape: &Shape) -> Option<()> {
    let mut value: Value = serde_json::from_str(data).ok()?;
    let map = value.as_object_mut()?;
    for (name, id) in ids {
        map.insert(name.to_string(), Value::String(id.to_string()));
    }
    encode(out, &value, shape)
}

struct Fields;

impl<'de> Visitor<'de> for Fields {
    type Value = bool;

    fn expecting(&self, out: &mut std::fmt::Formatter) -> std::fmt::Result {
        out.write_str("an object without its own ids")
    }

    fn visit_map<A: MapAccess<'de>>(self, mut map: A) -> Result<bool, A::Error> {
        let mut empty = true;
        while let Some(key) = map.next_key::<String>()? {
            if OWN_KEYS.contains(&key.as_str()) || key == "__proto__" || array_index(&key).is_some()
            {
                return Err(A::Error::custom("unexpected key"));
            }
            map.next_value::<IgnoredAny>()?;
            empty = false;
        }
        Ok(empty)
    }
}

pub fn raw_row(out: &mut Vec<u8>, data: &str, ids: &[(&str, &str)]) -> Option<()> {
    let mut source = serde_json::Deserializer::from_str(data);
    let empty = source.deserialize_map(Fields).ok()?;
    source.end().ok()?;
    out.extend_from_slice(data.trim_end().strip_suffix('}')?.as_bytes());
    for (index, (name, id)) in ids.iter().enumerate() {
        if index > 0 || !empty {
            out.push(b',');
        }
        write_string(out, name);
        out.push(b':');
        write_string(out, id);
    }
    out.push(b'}');
    Some(())
}

#[cfg(test)]
mod tests {
    use super::*;

    const IDS: [(&str, &str); 3] = [
        ("id", "prt_1"),
        ("sessionID", "ses_1"),
        ("messageID", "msg_1"),
    ];

    fn text(run: impl Fn(&mut Vec<u8>) -> Option<()>) -> Option<String> {
        let mut out = Vec::new();
        run(&mut out)?;
        String::from_utf8(out).ok()
    }

    #[test]
    fn writes_rows_like_the_server() {
        let data = r#"{"zzz":1,"text":"a","type":"text","metadata":{"b":1.0,"2":-0.0,"1":null}}"#;
        assert_eq!(
            text(|out| row(out, data, &IDS, &PART)).unwrap(),
            r#"{"id":"prt_1","sessionID":"ses_1","messageID":"msg_1","type":"text","text":"a","metadata":{"1":null,"2":0,"b":1}}"#
        );
        assert_eq!(
            text(|out| raw_row(out, r#"{"type":"text"}"#, &IDS[..1])).unwrap(),
            r#"{"type":"text","id":"prt_1"}"#
        );
        assert_eq!(
            text(|out| raw_row(out, "{}", &IDS[..1])).unwrap(),
            r#"{"id":"prt_1"}"#
        );
    }

    #[test]
    fn refuses_rows_it_cannot_vouch_for() {
        for data in [
            r#"{"type":"text"}"#,
            r#"{"type":"text","text":1}"#,
            r#"{"type":"text","text":"a","synthetic":null}"#,
            r#"{"type":"reasoning","text":"a","time":{"start":1.5}}"#,
            r#"{"type":"none"}"#,
            "[]",
        ] {
            assert!(text(|out| row(out, data, &IDS, &PART)).is_none(), "{data}");
        }
        for data in [r#"{"id":"x"}"#, "[]", r#"{"a":1} x"#, r#"{"a":}"#, "null"] {
            assert!(text(|out| raw_row(out, data, &IDS)).is_none(), "{data}");
        }
    }
}
