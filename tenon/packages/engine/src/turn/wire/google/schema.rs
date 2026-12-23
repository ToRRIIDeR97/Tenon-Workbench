use serde_json::{json, Map, Value};

use crate::turn::schema::js_text;
use crate::turn::truthy;

#[derive(Debug, PartialEq)]
pub enum Fault {
    Recursive,
    Refused(&'static str),
}

const MIXED: Fault = Fault::Refused(
    "Google does not support this JSON Schema enum. Enum values must share one supported primitive type and match the schema type.",
);
const UNKNOWN: Fault = Fault::Refused(
    "Google schema conversion only supports references to direct children of root-level $defs or definitions.",
);

struct Converter<'a> {
    root: &'a Value,
}

pub fn convert(schema: &Value) -> Result<Option<Value>, Fault> {
    Converter { root: schema }.convert(schema, true, &[])
}

fn unescaped(text: &str) -> Option<String> {
    let mut out = Vec::with_capacity(text.len());
    let mut rest = text.as_bytes();
    while let Some((&byte, after)) = rest.split_first() {
        rest = after;
        if byte != b'%' {
            out.push(byte);
            continue;
        }
        let hex = |index: usize| (*after.get(index)? as char).to_digit(16);
        out.push((hex(0)? * 16 + hex(1)?) as u8);
        rest = &after[2..];
    }
    String::from_utf8(out).ok()
}

fn kind_of(values: &[&Value], kind: Option<&Value>) -> Option<&'static str> {
    if values.is_empty() {
        return None;
    }
    let allows = |name: &str| match kind {
        None => true,
        Some(Value::Array(kinds)) => kinds.iter().any(|kind| kind == name),
        Some(kind) => kind == name,
    };
    if allows("string") && values.iter().all(|value| value.is_string()) {
        return Some("string");
    }
    if values.iter().all(|value| value.is_number()) {
        if allows("number") {
            return Some("number");
        }
        let whole = |value: &&Value| value.as_f64().is_some_and(|number| number.fract() == 0.0);
        if allows("integer") && values.iter().all(whole) {
            return Some("integer");
        }
    }
    let flags = values.iter().all(|value| value.is_boolean());
    (allows("boolean") && flags).then_some("boolean")
}

fn enumerate(
    values: &[Value],
    kind: Option<&Value>,
    out: &mut Map<String, Value>,
) -> Result<(), Fault> {
    let kinds = kind.and_then(Value::as_array);
    let listed = kinds.is_some_and(|kinds| kinds.iter().any(|kind| kind == "null"));
    let nullable = listed || kind.is_none() && values.contains(&Value::Null);
    let empty = !values.is_empty() && values.iter().all(Value::is_null);
    if empty && (kind.is_none_or(|kind| kind == "null") || listed) {
        out.insert("type".to_owned(), "null".into());
        if kinds.is_some() {
            out.shift_remove("anyOf");
        }
        return Ok(());
    }
    let kept = values.iter().filter(|value| !nullable || !value.is_null());
    let kept: Vec<&Value> = kept.collect();
    let name = kind_of(&kept, kind).ok_or(MIXED)?;
    out.insert("type".to_owned(), name.into());
    if kinds.is_some() {
        out.shift_remove("anyOf");
    }
    if nullable {
        out.insert("nullable".to_owned(), true.into());
    }
    if name != "string" {
        out.insert("format".to_owned(), "enum".into());
    }
    let texts = kept.into_iter().map(js_text).collect();
    out.insert("enum".to_owned(), texts);
    Ok(())
}

fn typed(kind: &Value, out: &mut Map<String, Value>) {
    let Some(kinds) = kind.as_array() else {
        out.insert("type".to_owned(), kind.clone());
        return;
    };
    let real: Vec<&Value> = kinds.iter().filter(|kind| *kind != "null").collect();
    match real.as_slice() {
        [] => drop(out.insert("type".to_owned(), "null".into())),
        [only] => drop(out.insert("type".to_owned(), (*only).clone())),
        many => {
            let many = many.iter().map(|kind| json!({ "type": kind })).collect();
            out.insert("anyOf".to_owned(), many);
        }
    }
    if !real.is_empty() && real.len() < kinds.len() {
        out.insert("nullable".to_owned(), true.into());
    }
}

impl Converter<'_> {
    fn list(&self, items: &[Value], resolving: &[String]) -> Result<Value, Fault> {
        let items = items.iter();
        let items = items.map(|item| Ok(self.convert(item, false, resolving)?.unwrap_or_default()));
        items.collect()
    }

    fn convert(
        &self,
        schema: &Value,
        root: bool,
        resolving: &[String],
    ) -> Result<Option<Value>, Fault> {
        let fields = match schema {
            Value::Null => return Ok(None),
            Value::Bool(_) => return Ok(Some(json!({ "type": "boolean", "properties": {} }))),
            Value::Object(fields) => fields,
            _ => return Ok(Some(json!({}))),
        };
        if !schema["$ref"].is_null() {
            return self.referenced(fields, root, resolving);
        }
        let described = Some(&schema["description"]).filter(|text| truthy(text));
        let properties = schema["properties"].as_object();
        let bare = schema["type"] == "object"
            && properties.is_none_or(Map::is_empty)
            && !truthy(&schema["additionalProperties"]);
        if bare {
            let mut out = json!({ "type": "object" });
            if let Some(text) = described {
                out["description"] = text.clone();
            }
            return Ok((!root).then_some(out));
        }

        let mut out = Map::new();
        for name in ["description", "required", "format"] {
            if truthy(&schema[name]) {
                out.insert(name.to_owned(), schema[name].clone());
            }
        }
        if truthy(&schema["type"]) {
            typed(&schema["type"], &mut out);
        }
        let single = fields.get("const").map(std::slice::from_ref);
        let values = schema["enum"].as_array().map(Vec::as_slice).or(single);
        if let Some(values) = values {
            enumerate(values, fields.get("type"), &mut out)?;
        }
        if let Some(properties) = properties {
            let mut converted = Map::new();
            for (name, property) in properties {
                if let Some(property) = self.convert(property, false, resolving)? {
                    converted.insert(name.clone(), property);
                }
            }
            out.insert("properties".to_owned(), converted.into());
        }
        let items = &schema["items"];
        if let Some(items) = items.as_array() {
            out.insert("items".to_owned(), self.list(items, resolving)?);
        } else if truthy(items) {
            let items = self.convert(items, false, resolving)?;
            out.insert("items".to_owned(), items.unwrap_or_default());
        }
        if let Some(all) = schema["allOf"].as_array() {
            out.insert("allOf".to_owned(), self.list(all, resolving)?);
        }
        if let Some(any) = schema["anyOf"].as_array() {
            self.any(any, &mut out, resolving)?;
        }
        if let Some(one) = schema["oneOf"].as_array() {
            out.insert("oneOf".to_owned(), self.list(one, resolving)?);
        }
        if let Some(least) = fields.get("minLength") {
            out.insert("minLength".to_owned(), least.clone());
        }
        Ok(Some(out.into()))
    }

    fn any(
        &self,
        any: &[Value],
        out: &mut Map<String, Value>,
        resolving: &[String],
    ) -> Result<(), Fault> {
        let real = any.iter().filter(|schema| schema["type"] != "null");
        let real: Vec<Value> = real.cloned().collect();
        if let [only] = real.as_slice() {
            if any.len() > 1 {
                if let Some(Value::Object(only)) = self.convert(only, false, resolving)? {
                    out.insert("nullable".to_owned(), true.into());
                    out.extend(only);
                }
                return Ok(());
            }
        }
        out.insert("anyOf".to_owned(), self.list(&real, resolving)?);
        if real.len() < any.len() {
            out.insert("nullable".to_owned(), true.into());
        }
        Ok(())
    }

    fn referenced(
        &self,
        fields: &Map<String, Value>,
        root: bool,
        resolving: &[String],
    ) -> Result<Option<Value>, Fault> {
        let reference = fields["$ref"].as_str().ok_or(UNKNOWN)?;
        let sources = [("#/$defs/", "$defs"), ("#/definitions/", "definitions")];
        let mut found = sources.iter();
        let found = found.find_map(|(prefix, key)| Some((reference.strip_prefix(prefix)?, key)));
        let (name, key) = found.ok_or(UNKNOWN)?;
        let name = Some(name).filter(|name| !name.is_empty() && !name.contains('/'));
        let name = name.and_then(unescaped).ok_or(UNKNOWN)?;
        let mut tildes = name.split('~').skip(1);
        if name.contains('/') || !tildes.all(|rest| rest.starts_with(['0', '1'])) {
            return Err(UNKNOWN);
        }
        let mut pieces = name.split('~');
        let mut plain = pieces.next().unwrap_or_default().to_owned();
        for piece in pieces {
            plain.push(if piece.starts_with('1') { '/' } else { '~' });
            plain.push_str(&piece[1..]);
        }
        let definitions = self.root[*key].as_object().ok_or(UNKNOWN)?;
        let definition = definitions.get(&plain).ok_or(UNKNOWN)?;
        let place = format!("{key}/{plain}");
        if resolving.contains(&place) {
            return Err(Fault::Recursive);
        }
        if *definition == false {
            return self.convert(definition, root, resolving);
        }
        let mut resolved = definition.as_object().cloned().unwrap_or_default();
        let siblings = fields.iter().filter(|(name, _)| *name != "$ref");
        resolved.extend(siblings.map(|(name, value)| (name.clone(), value.clone())));
        let mut resolving = resolving.to_vec();
        resolving.push(place);
        self.convert(&resolved.into(), root, &resolving)
    }
}
