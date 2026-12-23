use serde_json::{Map, Value};

use super::ToolError;

#[derive(Clone, Copy, Debug)]
pub enum Kind {
    Text,
    Flag,
    AtLeast(u32),
    Number,
    Positive,
    Choice(&'static [&'static str]),
    List(&'static [Field]),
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

struct Problem {
    message: String,
    path: String,
}

fn expected(what: &str) -> Problem {
    Problem {
        message: format!("Expected {what}"),
        path: String::new(),
    }
}

fn below(problem: Problem, step: &str) -> Problem {
    Problem {
        path: format!("[{step}]{}", problem.path),
        ..problem
    }
}

fn check(value: Value, kind: Kind, required: bool) -> Result<Value, Problem> {
    let wrong = |what: &str| {
        let optional = if required { "" } else { " | undefined" };
        Err(expected(&format!("{what}{optional}")))
    };
    match (kind, value) {
        (Kind::Text, value @ Value::String(_)) | (Kind::Flag, value @ Value::Bool(_)) => Ok(value),
        (Kind::Text, _) => wrong("string"),
        (Kind::Flag, _) => wrong("boolean"),
        (Kind::AtLeast(least), Value::Number(number)) => {
            match number.as_f64().unwrap_or(f64::NAN) {
                value if value.fract() != 0.0 || value.abs() > SAFE_INTEGER => {
                    Err(expected("an integer"))
                }
                value if value < f64::from(least) => Err(expected(&format!(
                    "a value greater than or equal to {least}"
                ))),
                _ => Ok(number.into()),
            }
        }
        (Kind::AtLeast(_), _) => wrong("number"),
        (Kind::Number, value @ Value::Number(_)) => Ok(value),
        (Kind::Number, _) => wrong("number"),
        (Kind::Positive, Value::Number(number)) => match number.as_f64().unwrap_or(f64::NAN) {
            value if value.fract() != 0.0 || value.abs() > SAFE_INTEGER => {
                Err(expected("an integer"))
            }
            value if value <= 0.0 => Err(expected("a value greater than 0")),
            _ => Ok(number.into()),
        },
        (Kind::Positive, _) => wrong("number"),
        (Kind::Choice(names), value) => {
            let names_text: Vec<_> = names.iter().map(|name| format!("\"{name}\"")).collect();
            let names_text = names_text.join(" | ");
            match value.as_str() {
                Some(name) if names.contains(&name) => Ok(value),
                Some(_) => Err(expected(&names_text)),
                None => wrong(&names_text),
            }
        }
        (Kind::List(fields), Value::Array(items)) => {
            let items = items.into_iter().enumerate().map(|(index, item)| {
                let item =
                    record(item, fields).map_err(|problem| below(problem, &index.to_string()))?;
                Ok(Value::Object(item))
            });
            items.collect()
        }
        (Kind::List(_), _) => wrong("array"),
    }
}

fn record(value: Value, fields: &[Field]) -> Result<Map<String, Value>, Problem> {
    let Value::Object(mut value) = value else {
        return Err(expected("object"));
    };
    let mut decoded = Map::new();
    for field in fields {
        let step = format!("\"{}\"", field.name);
        let Some(item) = value.remove(field.name) else {
            if field.required {
                let missing = Problem {
                    message: "Missing key".into(),
                    path: String::new(),
                };
                return Err(below(missing, &step));
            }
            continue;
        };
        let item = check(item, field.kind, field.required);
        decoded.insert(
            field.name.into(),
            item.map_err(|problem| below(problem, &step))?,
        );
    }
    Ok(decoded)
}

pub fn decode(tool: &str, args: Value, fields: &[Field]) -> Result<Map<String, Value>, ToolError> {
    record(args, fields).map_err(|Problem { message, path }| {
        let place = if path.is_empty() {
            path
        } else {
            format!("\n  at {path}")
        };
        ToolError::Failed(format!(
            "The {tool} tool was called with invalid arguments: SchemaError({message}{place}).\nPlease rewrite the input so it satisfies the expected schema."
        ))
    })
}

pub fn count(args: &Map<String, Value>, name: &str) -> Option<usize> {
    args.get(name)?.as_f64().map(|value| value as usize)
}

pub fn text<'a>(args: &'a Map<String, Value>, name: &str) -> &'a str {
    args.get(name).and_then(Value::as_str).unwrap_or_default()
}
