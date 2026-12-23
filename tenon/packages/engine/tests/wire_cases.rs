use serde_json::{json, Value};
use tenon_engine::json::stringify;
use tenon_engine::llm::{Framing, Sse};
use tenon_engine::turn::failure::{stored, Problem};
use tenon_engine::turn::wire::{prompt, Ask, Broken, Reader, Wire};
use tenon_engine::turn::{transform, Fields, Model};

fn fields(value: &Value) -> Fields {
    value.as_object().cloned().unwrap_or_default()
}

fn list(value: &Value) -> Vec<Value> {
    value.as_array().cloned().unwrap_or_default()
}

fn events(reader: &mut Reader, stream: &str, size: usize) -> Result<(), Broken> {
    let mut framing = Framing::Sse(Sse::plain());
    for chunk in stream.as_bytes().chunks(size) {
        for frame in framing.feed(chunk).unwrap() {
            reader.frame(&frame)?;
        }
    }
    reader.end()
}

fn run(npm: &str, input: &Value, size: usize) -> Value {
    let model: Model = serde_json::from_value(input["model"].clone()).unwrap();
    let wire = match npm {
        "@ai-sdk/azure chat" => Wire::OpenAiChat,
        npm => Wire::from_npm(npm).unwrap(),
    };
    let failed = |problem: &Problem| stored(&model.provider_id, problem);
    let options = fields(&input["options"]);
    let tools = list(&input["tools"]);
    let made = prompt::convert(list(&input["messages"])).and_then(|prompt| {
        let prompt = transform::messages(prompt, &model, &fields(&input["settings"]));
        let ask = Ask {
            model: &model,
            prompt: &prompt,
            tools: &tools,
            tool_choice: input["choice"].as_str(),
            max_output_tokens: input["params"]["most"].as_f64(),
            temperature: input["params"]["temperature"].as_f64(),
            top_p: input["params"]["topP"].as_f64(),
            top_k: input["params"]["topK"].as_f64(),
            include_usage: input["includeUsage"] == true,
            beta: input["beta"].as_str().unwrap_or_default(),
            options: &options,
        };
        let known = list(&input["known"]);
        let known = known.iter().filter_map(Value::as_str).map(str::to_owned);
        let mut count = 0;
        let fresh = move || {
            count += 1;
            format!("fresh-{count}")
        };
        let made = wire.request(&ask)?;
        Ok((made, wire.reader(&ask, known.collect(), Box::new(fresh))))
    });
    let (sent, mut reader) = match made {
        Ok(made) => made,
        Err(message) => {
            return json!({ "events": [], "failed": failed(&Problem::Other(&message)) });
        }
    };
    let reply = input["stream"].as_str().unwrap();
    let ended = match input["status"].as_u64() {
        Some(status) => Err(wire.refused(status as u16, "Refused", reply)),
        None => events(&mut reader, reply, size),
    };
    let url = format!("https://api.test/v1{}", wire.path());
    let mut out = json!({ "url": url, "body": sent.body, "events": reader.take() });
    let beta = sent.headers.first().map(|(_, beta)| beta.as_str());
    if let Some(beta) = beta.or(input["beta"].as_str()) {
        out["beta"] = beta.into();
    }
    if let Err(broken) = ended {
        out["failed"] =
            failed(&broken.problem(&url, Some(&json!({ "content-type": "text/event-stream" }))));
    }
    out
}

fn short(value: &mut Value) {
    match value {
        Value::String(text) => {
            for end in [".\nError message: JSON Parse error", ".\nError message: ["] {
                if let Some(at) = text.find(end) {
                    text.truncate(at + 1);
                }
            }
        }
        Value::Array(items) => items.iter_mut().for_each(short),
        Value::Object(map) => map.values_mut().for_each(short),
        _ => {}
    }
}

fn ids(value: &mut Value) {
    let mut names: Vec<String> = Vec::new();
    for event in value["events"].as_array_mut().into_iter().flatten() {
        if event["type"] == "tool-error" {
            event.as_object_mut().unwrap().shift_remove("error");
        }
        if let Some(id) = event["id"].as_str().map(str::to_owned) {
            let known = names.iter().position(|name| *name == id);
            let at = known.unwrap_or_else(|| {
                names.push(id);
                names.len() - 1
            });
            event["id"] = format!("#{at}").into();
        }
    }
}

fn plain(mut value: Value) -> Value {
    if let Some(map) = value.as_object_mut() {
        if let Some(headers) = map.shift_remove("headers") {
            if !headers["anthropic-beta"].is_null() {
                map.insert("beta".to_owned(), headers["anthropic-beta"].clone());
            }
        }
    }
    short(&mut value);
    ids(&mut value);
    serde_json::from_str(&stringify(&value)).unwrap()
}

fn forgive(npm: &str, got: &mut Value, wanted: &Value) {
    let (more, less) = (list(&got["events"]), list(&wanted["events"]));
    if more.starts_with(&less) {
        got["events"] = less.into();
    }
    let crash = "undefined is not an object (evaluating ";
    let late = "Expected 'function.name' to be a string.";
    let body = &wanted["failed"]["data"]["responseBody"];
    if body
        .as_str()
        .is_some_and(|body| body.starts_with(r#"{"name":"AI_"#))
    {
        got["failed"]["data"]["responseBody"] = body.clone();
    }
    let message = &wanted["failed"]["data"]["message"];
    let crashed = message.as_str().is_some_and(|text| text.starts_with(crash));
    if crashed || (npm == "@ai-sdk/deepinfra" && message == late) {
        assert!(got.get("failed").is_some());
        got["failed"] = wanted["failed"].clone();
    }
}

fn differences(path: &str, got: &Value, wanted: &Value) {
    match (got, wanted) {
        _ if got == wanted => {}
        (Value::Object(left), Value::Object(right)) => {
            let names = left
                .keys()
                .chain(right.keys().filter(|name| !left.contains_key(*name)));
            for name in names {
                differences(&format!("{path}.{name}"), &got[name], &wanted[name]);
            }
        }
        (Value::Array(left), Value::Array(right)) => {
            for index in 0..left.len().max(right.len()) {
                differences(&format!("{path}[{index}]"), &got[index], &wanted[index]);
            }
        }
        _ => match (path, got.as_str(), wanted.as_str()) {
            (".body", Some(left), Some(right)) if left != right => {
                let parsed = |text| serde_json::from_str::<Value>(text).unwrap();
                println!("  bodies differ, in these fields or only in key order");
                differences("body", &parsed(left), &parsed(right));
            }
            _ => println!("  {path}\n    wanted {wanted}\n    got    {got}"),
        },
    }
}

#[test]
fn requests_and_streams_match_the_shared_cases() {
    let shared = concat!(
        env!("CARGO_MANIFEST_DIR"),
        "/tests/fixtures/wire-cases.jsonl"
    );
    let file = std::env::var("CASES").unwrap_or_else(|_| shared.to_owned());
    let mut wrong = 0;
    for (index, line) in std::fs::read_to_string(file).unwrap().lines().enumerate() {
        let case: Value = serde_json::from_str(line).unwrap();
        let npm = case["npm"].as_str().unwrap();
        let wanted = plain(case["output"].clone());
        let mut got = plain(run(npm, &case["input"], index % 7 + 1));
        if wanted.get("failed").is_some() {
            forgive(npm, &mut got, &wanted);
        }
        if got != wanted {
            wrong += 1;
            if wrong <= 12 {
                println!("{index} {npm}");
                differences("", &got, &wanted);
                println!("  from   {}", case["input"]["stream"]);
            }
        }
    }
    assert_eq!(wrong, 0);
}
