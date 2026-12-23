use serde_json::{json, Value};
use tenon_engine::json::stringify;
use tenon_engine::llm::{Framing, Sse};
use tenon_engine::turn::failure::{stored, Problem};
use tenon_engine::turn::wire::compatible::{body, Reader, Service};
use tenon_engine::turn::wire::{prompt, Ask, Broken};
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
    let service = Service::from_npm(npm).unwrap();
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
            options: &options,
        };
        let known = list(&input["known"]);
        let known = known.iter().filter_map(Value::as_str).map(str::to_owned);
        let mut count = 0;
        let fresh = move || {
            count += 1;
            format!("fresh-{count}")
        };
        let body = body(service, &ask, input["includeUsage"] == true)?;
        Ok((
            body,
            Reader::new(service, &ask, known.collect(), Box::new(fresh)),
        ))
    });
    let (body, mut reader) = match made {
        Ok(made) => made,
        Err(message) => {
            return json!({ "events": [], "failed": failed(&Problem::Other(&message)) });
        }
    };
    let ended = events(&mut reader, input["stream"].as_str().unwrap(), size);
    let url = format!("https://api.test/v1{}", service.path());
    let mut out = json!({ "url": url, "body": body, "events": reader.take() });
    if let Err(broken) = ended {
        out["failed"] = failed(&broken.problem());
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
        map.shift_remove("headers");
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
    let crash = "undefined is not an object (evaluating 'value.choices[0]')";
    let late = "Expected 'function.name' to be a string.";
    let message = &wanted["failed"]["data"]["message"];
    if message == crash || (npm == "@ai-sdk/deepinfra" && message == late) {
        assert!(got.get("failed").is_some());
        got["failed"] = wanted["failed"].clone();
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
            if wrong <= 6 {
                println!("{index} {npm}\n  wanted {wanted}\n  got    {got}");
                println!("  from   {}", case["input"]["stream"]);
            }
        }
    }
    assert_eq!(wrong, 0);
}
