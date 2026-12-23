use serde_json::{json, Value};

use super::args::{decode, need, Field, Kind};
use super::{ask_any, Host, Output, Result, ToolError};

const TODO: [Field; 3] = [
    need("content", Kind::Text),
    need("status", Kind::Text),
    need("priority", Kind::Text),
];
const FIELDS: [Field; 1] = [need("todos", Kind::List(&TODO))];

pub async fn run<H: Host>(host: &H, args: Value) -> Result<Output> {
    let mut args = decode("todowrite", args, &FIELDS)?;
    ask_any(host, "todowrite", "*", json!({})).await?;
    let todos = args.remove("todos").unwrap_or_default();
    host.save_todos(todos.clone()).await?;
    let open = todos.as_array().into_iter().flatten();
    let open = open.filter(|todo| todo["status"] != "completed").count();
    let output = serde_json::to_string_pretty(&todos)
        .map_err(|error| ToolError::Failed(error.to_string()))?;
    Ok(Output {
        title: format!("{open} todos"),
        output,
        metadata: json!({ "todos": todos }),
        attachments: Vec::new(),
    })
}
