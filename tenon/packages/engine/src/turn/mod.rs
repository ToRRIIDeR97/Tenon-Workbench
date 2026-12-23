pub mod failure;
pub mod history;
pub mod messages;
pub mod model;
pub mod options;
pub mod request;
pub mod retry;
pub mod schema;
pub mod system;
pub mod transform;
pub mod variants;
pub mod wire;

pub use model::Model;

use serde_json::{Map, Value};

pub type Fields = Map<String, Value>;

pub fn truthy(value: &Value) -> bool {
    match value {
        Value::Null => false,
        Value::Bool(flag) => *flag,
        Value::Number(number) => number.as_f64().is_some_and(|number| number != 0.0),
        Value::String(text) => !text.is_empty(),
        Value::Array(_) | Value::Object(_) => true,
    }
}

pub fn merged(target: &Fields, source: &Fields) -> Fields {
    let mut out = target.clone();
    for (key, value) in source {
        let value = match (target.get(key), value) {
            (Some(Value::Object(before)), Value::Object(after)) => {
                Value::Object(merged(before, after))
            }
            _ => value.clone(),
        };
        out.insert(key.clone(), value);
    }
    out
}

fn has_any(text: &str, needles: &[&str]) -> bool {
    needles.iter().any(|needle| text.contains(needle))
}

fn whole(number: f64) -> Value {
    if number.fract() == 0.0 && number.abs() < 9e15 {
        return Value::from(number as i64);
    }
    Value::from(number)
}
