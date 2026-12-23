use serde_json::{json, Map, Value};

use super::{truthy, Fields, Model};
use crate::json::js_number;

const TYPES: [&str; 7] = [
    "string", "number", "boolean", "integer", "object", "array", "null",
];
const COMBINERS: [&str; 3] = ["anyOf", "oneOf", "allOf"];

fn has_key(schema: &Fields, keys: &[&str]) -> bool {
    keys.iter().any(|key| schema.contains_key(*key))
}

fn each(fields: &Fields, change: fn(&Value) -> Value) -> Value {
    let changed = fields
        .iter()
        .map(|(key, value)| (key.clone(), change(value)));
    Value::Object(changed.collect())
}

fn listed(items: &[Value], change: fn(&Value) -> Value) -> Value {
    items.iter().map(change).collect()
}

fn openai(value: &Value) -> Value {
    let schema = match value {
        Value::Bool(_) => return json!({ "type": "string" }),
        Value::Array(items) => return listed(items, openai),
        Value::Object(schema) => schema,
        _ => return value.clone(),
    };
    let mut out = Map::new();
    let mut set = |key: &str, value: Value| drop(out.insert(key.to_owned(), value));
    for key in ["$ref", "description"] {
        if value[key].is_string() {
            set(key, value[key].clone());
        }
    }
    if let Some(only) = schema.get("const") {
        set("enum", json!([only]));
    } else if value["enum"].is_array() {
        set("enum", value["enum"].clone());
    }
    if let Some(properties) = value["properties"].as_object() {
        set("properties", each(properties, openai));
    }
    if let Some(required) = value["required"].as_array() {
        let names = required.iter().filter(|name| name.is_string()).cloned();
        set("required", names.collect());
    }
    if let Some(items) = schema.get("items") {
        set("items", openai(items));
    }
    match schema.get("additionalProperties") {
        Some(Value::Bool(open)) => set("additionalProperties", (*open).into()),
        Some(extra) => set("additionalProperties", openai(extra)),
        None => {}
    }
    for key in COMBINERS {
        if let Some(options) = value[key].as_array() {
            set(key, listed(options, openai));
        }
    }
    for key in ["$defs", "definitions"] {
        if let Some(named) = value[key].as_object() {
            set(key, each(named, openai));
        }
    }

    let known = |name: &&str| TYPES.contains(name);
    let mut types: Vec<&str> = match &value["type"] {
        Value::String(name) => Some(name.as_str()).filter(known).into_iter().collect(),
        Value::Array(names) => names
            .iter()
            .filter_map(Value::as_str)
            .filter(known)
            .collect(),
        _ => Vec::new(),
    };
    if types.is_empty() {
        if out.contains_key("$ref") || has_key(&out, &COMBINERS) {
            return Value::Object(out);
        }
        let bounds = [
            "minimum",
            "maximum",
            "exclusiveMinimum",
            "exclusiveMaximum",
            "multipleOf",
        ];
        types.push(
            if has_key(schema, &["properties", "required", "additionalProperties"]) {
                "object"
            } else if has_key(schema, &["items", "prefixItems"]) {
                "array"
            } else if out.contains_key("enum") || schema.contains_key("format") {
                "string"
            } else if has_key(schema, &bounds) {
                "number"
            } else {
                return json!({});
            },
        );
    }
    let kind = match types[..] {
        [only] => json!(only),
        _ => json!(types),
    };
    out.insert("type".to_owned(), kind);
    if types.contains(&"object") && !out.contains_key("properties") {
        out.insert("properties".to_owned(), json!({}));
    }
    if types.contains(&"array") && !out.contains_key("items") {
        out.insert("items".to_owned(), json!({ "type": "string" }));
    }
    Value::Object(out)
}

fn moonshot(value: &Value) -> Value {
    match value {
        Value::Array(items) => listed(items, moonshot),
        Value::Object(_) if value["$ref"].is_string() => json!({ "$ref": value["$ref"] }),
        Value::Object(schema) => {
            let mut out = each(schema, moonshot);
            if let Some(items) = out["items"].as_array() {
                let first = items.first().filter(|first| !first.is_null());
                out["items"] = first.cloned().unwrap_or_else(|| json!({}));
            }
            out
        }
        _ => value.clone(),
    }
}

pub(super) fn js_text(value: &Value) -> String {
    match value {
        Value::Null => "null".to_owned(),
        Value::Bool(flag) => flag.to_string(),
        Value::Number(number) => js_number(number.as_f64().unwrap_or_default()),
        Value::String(text) => text.clone(),
        Value::Array(items) => {
            let items = items.iter().map(|item| match item {
                Value::Null => String::new(),
                item => js_text(item),
            });
            items.collect::<Vec<_>>().join(",")
        }
        Value::Object(_) => "[object Object]".to_owned(),
    }
}

fn combines(schema: &Fields) -> bool {
    let is_list = |key: &&str| schema.get(*key).is_some_and(Value::is_array);
    COMBINERS.iter().any(is_list)
}

fn says_something(schema: &Fields) -> bool {
    let keys = [
        "type",
        "properties",
        "items",
        "prefixItems",
        "enum",
        "const",
        "$ref",
        "additionalProperties",
        "patternProperties",
        "required",
        "not",
        "if",
        "then",
        "else",
    ];
    combines(schema) || has_key(schema, &keys)
}

fn gemini(value: &Value) -> Value {
    let schema = match value {
        Value::Array(items) => return listed(items, gemini),
        Value::Object(schema) => schema,
        _ => return value.clone(),
    };
    let mut out = Map::new();
    let is = |out: &Fields, kind: &str| out.get("type").is_some_and(|found| found == kind);
    for (key, value) in schema {
        match value {
            Value::Array(options) if key == "enum" => {
                let options = options.iter().map(|option| js_text(option).into());
                out.insert(key.clone(), Value::Array(options.collect()));
                if is(&out, "integer") || is(&out, "number") {
                    out.insert("type".to_owned(), "string".into());
                }
            }
            _ => drop(out.insert(key.clone(), gemini(value))),
        }
    }
    if let Some(Value::Array(types)) = out.get("type") {
        let nullable = types.iter().any(|kind| kind == "null");
        let kinds = types.iter().filter(|kind| *kind != "null");
        let kinds: Vec<Value> = kinds.map(|kind| json!({ "type": kind })).collect();
        if kinds.is_empty() {
            out.insert("type".to_owned(), "null".into());
        } else {
            out.shift_remove("type");
            out.insert("anyOf".to_owned(), kinds.into());
            if nullable {
                out.insert("nullable".to_owned(), true.into());
            }
        }
    }
    if is(&out, "object") {
        let known = out.get("properties").filter(|known| truthy(known)).cloned();
        if let (Some(known), Some(Value::Array(required))) = (known, out.get_mut("required")) {
            required.retain(|name| name.as_str().is_some_and(|name| known.get(name).is_some()));
        }
    }
    if is(&out, "array") && !combines(&out) {
        let items = out.entry("items").or_insert(Value::Null);
        if items.is_null() {
            *items = json!({});
        }
        if let Value::Object(items) = items {
            if !says_something(items) {
                items.insert("type".to_owned(), "string".into());
            }
        }
    }
    let scalar = out.get("type").is_some_and(truthy) && !is(&out, "object");
    if scalar && !combines(&out) {
        out.shift_remove("properties");
        out.shift_remove("required");
    }
    Value::Object(out)
}

pub fn for_model(model: &Model, schema: &Value) -> Value {
    let mut schema = schema.clone();
    if model.npm_is(&["@ai-sdk/openai", "@ai-sdk/azure"]) {
        schema = openai(&schema);
    }
    if model.provider_id == "moonshotai" || model.api.id.to_lowercase().contains("kimi") {
        schema = moonshot(&schema);
    }
    if model.provider_id == "google" || model.api.id.contains("gemini") {
        schema = gemini(&schema);
    }
    schema
}
