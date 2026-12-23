use std::collections::HashMap;
use std::fs::{self, OpenOptions};
use std::io::{self, BufRead, Write};

use serde_json::{json, Map, Value};

fn send(mut message: Map<String, Value>) {
    message.insert("jsonrpc".into(), "2.0".into());
    let body = Value::Object(message).to_string();
    print!("Content-Length: {}\r\n\r\n{body}", body.len());
    io::stdout().flush().unwrap();
}

fn fill(value: &Value, params: &Value) -> Value {
    match value {
        Value::String(text) if text == "$URI" => params["textDocument"]["uri"].clone(),
        Value::String(text) if text == "$VERSION" => params["textDocument"]["version"].clone(),
        Value::Array(items) => items.iter().map(|item| fill(item, params)).collect(),
        Value::Object(items) => {
            let items = items
                .iter()
                .map(|(key, item)| (key.clone(), fill(item, params)));
            Value::Object(items.collect())
        }
        other => other.clone(),
    }
}

fn filled(value: &Value, params: &Value) -> Map<String, Value> {
    fill(value, params).as_object().cloned().unwrap()
}

fn read(input: &mut impl BufRead) -> Option<Map<String, Value>> {
    let mut size = 0;
    loop {
        let mut line = String::new();
        if input.read_line(&mut line).unwrap() == 0 {
            return None;
        }
        match line.trim_end().split_once(": ") {
            Some((_, value)) => size = value.parse().unwrap(),
            None => break,
        }
    }
    let mut body = vec![0; size];
    input.read_exact(&mut body).unwrap();
    serde_json::from_slice(&body).unwrap()
}

fn main() {
    let mut args = std::env::args().skip(1);
    let plan = fs::read_to_string(args.next().unwrap()).unwrap();
    let plan: Value = serde_json::from_str(&plan).unwrap();
    let mut log = OpenOptions::new();
    let mut log = log
        .append(true)
        .create(true)
        .open(args.next().unwrap())
        .unwrap();
    let mut counts = HashMap::new();
    let mut requests = 0;
    let mut input = io::stdin().lock();
    while let Some(mut message) = read(&mut input) {
        message.shift_remove("jsonrpc");
        let id = message.shift_remove("id");
        let method = message.get("method").and_then(Value::as_str);
        let method = method.map(str::to_owned);
        if method.as_deref() == Some("initialize") && message["params"]["processId"].is_number() {
            message["params"]["processId"] = "number".into();
        }
        writeln!(log, "{}", json!(message)).unwrap();
        let Some(method) = method else {
            continue;
        };
        let params = message.get("params").cloned().unwrap_or_default();
        for next in plan["after"][&method].as_array().into_iter().flatten() {
            let mut next = filled(next, &params);
            if let Some(id) = next.get_mut("id") {
                requests += 1;
                *id = requests.into();
            }
            send(next);
        }
        let Some(id) = id else {
            continue;
        };
        let mut answer = match plan["answers"][&method].as_array() {
            Some(answers) => {
                let count: &mut usize = counts.entry(method).or_default();
                *count += 1;
                filled(&answers[(*count - 1) % answers.len()], &params)
            }
            None => filled(
                &json!({ "error": { "code": -32601, "message": "Unknown" } }),
                &params,
            ),
        };
        answer.insert("id".into(), id);
        send(answer);
    }
}
