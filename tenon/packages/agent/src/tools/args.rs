use serde_json::{Map, Value};

use super::ToolError;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Kind {
    Text,
    Flag,
    Count,
}

#[derive(Clone, Copy, Debug)]
pub struct Field {
    pub name: &'static str,
    pub kind: Kind,
    pub required: bool,
}

pub const fn need(name: &'static str, kind: Kind) -> Field {
    Field {
        name,
        kind,
        required: true,
    }
}

pub const fn maybe(name: &'static str, kind: Kind) -> Field {
    Field {
        name,
        kind,
        required: false,
    }
}

const SAFE_INTEGER: f64 = 9_007_199_254_740_991.0;

fn problem(value: &Value, kind: Kind) -> Option<&'static str> {
    match (kind, value) {
        (Kind::Text, Value::String(_)) | (Kind::Flag, Value::Bool(_)) => None,
        (Kind::Text, _) => Some("string"),
        (Kind::Flag, _) => Some("boolean"),
        (Kind::Count, Value::Number(number)) => match number.as_f64().unwrap_or(f64::NAN) {
            number if number.fract() != 0.0 || number.abs() > SAFE_INTEGER => Some("an integer"),
            number if number < 0.0 => Some("a value greater than or equal to 0"),
            _ => None,
        },
        (Kind::Count, _) => Some("number"),
    }
}

pub fn decode(tool: &str, args: Value, fields: &[Field]) -> Result<Map<String, Value>, ToolError> {
    let fail = |detail: String| {
        ToolError::Failed(format!(
            "The {tool} tool was called with invalid arguments: SchemaError({detail}).\nPlease rewrite the input so it satisfies the expected schema."
        ))
    };
    let Value::Object(mut args) = args else {
        return Err(fail("Expected object".into()));
    };
    let mut decoded = Map::new();
    for field in fields {
        let at = |detail: String| fail(format!("{detail}\n  at [\"{}\"]", field.name));
        let Some(value) = args.remove(field.name) else {
            if field.required {
                return Err(at("Missing key".into()));
            }
            continue;
        };
        if let Some(expected) = problem(&value, field.kind) {
            let refined = expected.contains(' ');
            let optional = if field.required || refined {
                ""
            } else {
                " | undefined"
            };
            return Err(at(format!("Expected {expected}{optional}")));
        }
        decoded.insert(field.name.to_owned(), value);
    }
    Ok(decoded)
}

pub fn text<'a>(args: &'a Map<String, Value>, name: &str) -> &'a str {
    args.get(name).and_then(Value::as_str).unwrap_or_default()
}
