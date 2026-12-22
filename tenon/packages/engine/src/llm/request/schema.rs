use serde_json::{json, Map, Value};

use super::js_string;

pub fn compatible(schema: &Value, target: Option<&str>) -> Value {
    without_dropped(target, adapted(schema, target))
}

pub fn openai_compatible(schema: &Value, target: Option<&str>) -> Value {
    without_dropped(target, openai(&adapted(schema, target)))
}

pub fn gemini_compatible(schema: &Value, target: Option<&str>) -> Option<Value> {
    let projected = project(&sanitize(&adapted(schema, target)))?;
    Some(without_dropped(Some("gemini"), projected))
}

fn without_dropped(target: Option<&str>, mut schema: Value) -> Value {
    fn prune(schema: &mut Value) {
        match schema {
            Value::Array(items) => items.iter_mut().for_each(prune),
            Value::Object(map) => {
                if let Some(Value::Object(properties)) = map.get_mut("properties") {
                    properties.retain(|_, property| !property.is_null());
                }
                map.values_mut().for_each(prune);
            }
            _ => {}
        }
    }
    if target == Some("gemini") {
        prune(&mut schema);
    }
    schema
}

fn adapted(schema: &Value, target: Option<&str>) -> Value {
    match target {
        Some("gemini") => project(&sanitize(schema)).unwrap_or_else(|| json!({})),
        Some("moonshot") => match moonshot(schema) {
            Value::Object(map) => Value::Object(map),
            _ => json!({}),
        },
        _ => schema.clone(),
    }
}

fn without_nulls(value: &Value) -> Value {
    let map = match value {
        Value::Array(items) => return items.iter().map(without_nulls).collect(),
        Value::Object(map) => map,
        value => return value.clone(),
    };
    let mut fields: Map<_, _> = map
        .iter()
        .filter(|(key, _)| *key != "anyOf")
        .map(|(key, field)| (key.clone(), without_nulls(field)))
        .collect();
    if let Some(Value::Array(variants)) = map.get("anyOf") {
        let mut variants: Vec<Value> = variants
            .iter()
            .filter(|variant| variant["type"] != "null")
            .map(without_nulls)
            .collect();
        match &mut variants[..] {
            [Value::Object(only)] => fields.extend(std::mem::take(only)),
            _ => {
                fields.insert("anyOf".to_owned(), Value::Array(variants));
            }
        }
    }
    Value::Object(fields)
}

fn openai(schema: &Value) -> Value {
    let mut fields = schema.as_object().cloned().unwrap_or_default();
    let variants: Vec<Value> = match fields.get("anyOf") {
        Some(Value::Array(variants)) => {
            let records = variants.iter().filter(|variant| variant.is_object());
            records.cloned().collect()
        }
        _ => Vec::new(),
    };
    if !variants.is_empty() {
        fields.shift_remove("anyOf");
    }
    fields.insert("type".to_owned(), json!("object"));
    if !variants.is_empty() {
        let properties = variants.iter().fold(Map::new(), |found, variant| {
            let mut merged = variant["properties"]
                .as_object()
                .cloned()
                .unwrap_or_default();
            merged.extend(found);
            merged
        });
        fields.insert("properties".to_owned(), Value::Object(properties));
        fields.insert("additionalProperties".to_owned(), json!(false));
    }
    without_nulls(&Value::Object(fields))
}

fn tuple(items: &[Value]) -> Value {
    let mut projected: Vec<Value> = items.iter().map(moonshot).collect();
    match projected.len() {
        0 => json!({}),
        1 => projected.remove(0),
        _ => json!({ "anyOf": projected }),
    }
}

fn moonshot(schema: &Value) -> Value {
    let map = match schema {
        Value::Array(items) => return items.iter().map(moonshot).collect(),
        Value::Object(map) => map,
        value => return value.clone(),
    };
    if let Some(Value::String(target)) = map.get("$ref") {
        return json!({ "$ref": target });
    }
    let mut result = Map::new();
    for (key, value) in map {
        let (key, value) = match (key.as_str(), value) {
            ("items", Value::Array(items)) => ("items", tuple(items)),
            ("prefixItems", _) if map.contains_key("items") => continue,
            ("prefixItems", Value::Array(items)) => ("items", tuple(items)),
            ("prefixItems", _) => ("items", tuple(&[])),
            ("unevaluatedItems", _) => continue,
            (key, value) => (key, moonshot(value)),
        };
        result.insert(key.to_owned(), value);
    }
    Value::Object(result)
}

const INTENT: [&str; 14] = [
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

fn combines(map: &Map<String, Value>) -> bool {
    ["anyOf", "oneOf", "allOf"]
        .iter()
        .any(|key| map.get(*key).is_some_and(Value::is_array))
}

fn sanitize(schema: &Value) -> Value {
    let map = match schema {
        Value::Array(items) => return items.iter().map(sanitize).collect(),
        Value::Object(map) => map,
        value => return value.clone(),
    };
    let mut result: Map<String, Value> = map
        .iter()
        .map(|(key, value)| match value {
            Value::Array(items) if key == "enum" => {
                let shown = items.iter().map(|item| Value::from(js_string(Some(item))));
                (key.clone(), shown.collect())
            }
            value => (key.clone(), sanitize(value)),
        })
        .collect();
    let is = |result: &Map<String, Value>, kind: &str| {
        result.get("type").is_some_and(|found| found == kind)
    };
    if result.get("enum").is_some_and(Value::is_array)
        && (is(&result, "integer") || is(&result, "number"))
    {
        result.insert("type".to_owned(), json!("string"));
    }
    if is(&result, "object") {
        if let (Some(Value::Object(properties)), Some(Value::Array(required))) =
            (result.get("properties"), result.get("required"))
        {
            let known = |field: &&Value| {
                field
                    .as_str()
                    .is_some_and(|field| properties.contains_key(field))
            };
            let kept = required.iter().filter(known).cloned().collect();
            result.insert("required".to_owned(), kept);
        }
    }
    if is(&result, "array") && !combines(&result) {
        let items = result.entry("items").or_insert(Value::Null);
        if items.is_null() {
            *items = json!({});
        }
        if let Value::Object(items) = items {
            if !combines(items) && !INTENT.iter().any(|key| items.contains_key(*key)) {
                items.insert("type".to_owned(), json!("string"));
            }
        }
    }
    let typed = result.get("type").is_some_and(Value::is_string);
    if typed && !is(&result, "object") && !combines(&result) {
        result.shift_remove("properties");
        result.shift_remove("required");
    }
    Value::Object(result)
}

fn falsy(value: Option<&Value>) -> bool {
    match value {
        None | Some(Value::Null | Value::Bool(false)) => true,
        Some(Value::Number(number)) => number.as_f64() == Some(0.0),
        Some(Value::String(text)) => text.is_empty(),
        Some(_) => false,
    }
}

fn project(schema: &Value) -> Option<Value> {
    let map = schema.as_object()?;
    let properties = map.get("properties").and_then(Value::as_object);
    if schema["type"] == "object"
        && properties.is_none_or(Map::is_empty)
        && falsy(map.get("additionalProperties"))
    {
        return None;
    }
    let each = |items: &Vec<Value>| -> Value {
        let projected = items
            .iter()
            .map(|item| project(item).unwrap_or(Value::Null));
        projected.collect()
    };
    let group = |name: &str| Some(each(map.get(name)?.as_array()?));
    let types = map.get("type").and_then(Value::as_array);
    Some(super::fields([
        ("description", map.get("description").cloned()),
        ("required", map.get("required").cloned()),
        ("format", map.get("format").cloned()),
        (
            "type",
            match types {
                Some(types) => types.iter().find(|name| *name != "null").cloned(),
                None => map.get("type").cloned(),
            },
        ),
        (
            "nullable",
            types
                .filter(|types| types.iter().any(|name| name == "null"))
                .map(|_| json!(true)),
        ),
        (
            "enum",
            match map.get("const") {
                Some(only) => Some(json!([only])),
                None => map.get("enum").cloned(),
            },
        ),
        (
            "properties",
            properties.map(|properties| {
                let projected = properties
                    .iter()
                    .map(|(key, value)| (key.clone(), project(value).unwrap_or(Value::Null)));
                Value::Object(projected.collect())
            }),
        ),
        (
            "items",
            match map.get("items") {
                Some(Value::Array(items)) => Some(each(items)),
                Some(items) => project(items),
                None => None,
            },
        ),
        ("allOf", group("allOf")),
        ("anyOf", group("anyOf")),
        ("oneOf", group("oneOf")),
        ("minLength", map.get("minLength").cloned()),
    ]))
}
