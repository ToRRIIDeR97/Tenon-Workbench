use serde_json::{json, Map, Value};
use tenon_engine::json::stringify;
use tenon_engine::turn::failure::{stored, Call, Problem};
use tenon_engine::turn::request::{headers, Sender};
use tenon_engine::turn::{
    history, messages, options, retry, schema, system, transform, variants, Fields, Model,
};

fn fields(value: &Value) -> Fields {
    value.as_object().cloned().unwrap_or_default()
}

fn model(input: &Value) -> Model {
    serde_json::from_value(input["model"].clone()).unwrap()
}

fn list(value: &Value) -> Vec<Value> {
    value.as_array().cloned().unwrap_or_default()
}

fn object(entries: Vec<(&str, Option<Value>)>) -> Value {
    let present = entries
        .into_iter()
        .filter_map(|(name, value)| Some((name.to_owned(), value?)));
    Value::Object(present.collect::<Map<_, _>>())
}

fn id(info: Option<&Value>) -> Option<Value> {
    info.map(|info| info["id"].clone())
}

fn as_history(input: &Value) -> Value {
    let stored = list(&input["stored"]);
    let latest = history::latest(&stored);
    let kept = history::without_compacted(stored.iter().rev().cloned());
    let kept = kept.iter().map(|message| message["info"]["id"].clone());
    object(vec![
        ("kept", Some(kept.collect())),
        ("user", id(latest.user)),
        ("assistant", id(latest.assistant)),
        ("finished", id(latest.finished)),
        (
            "tasks",
            Some(latest.tasks.iter().map(|task| task["id"].clone()).collect()),
        ),
    ])
}

fn as_prepared(input: &Value) -> Value {
    let (model, ask) = (model(input), &input["ask"]);
    let (agent, provider) = (&ask["agent"], fields(&ask["provider"]));
    let parts = list(&ask["system"]);
    let parts: Vec<&str> = parts.iter().filter_map(Value::as_str).collect();
    let own = agent["prompt"].as_str().filter(|prompt| !prompt.is_empty());
    let prompt = own.map_or_else(|| system::for_model(&model), str::to_owned);
    let text = system::joined(&prompt, &parts, ask["userSystem"].as_str());
    let choice = options::Choice {
        session: "ses_1",
        provider: &provider,
        agent: &fields(&agent["options"]),
        variant: ask["variant"].as_str(),
        small: ask["small"] == true,
    };
    let number = |value: f64| match value.fract() == 0.0 {
        true => json!(value as i64),
        false => json!(value),
    };
    let temperature = agent["temperature"]
        .as_f64()
        .or(options::temperature(&model));
    let temperature = temperature.filter(|_| model.capabilities.temperature);
    let top_p = agent["topP"].as_f64().or(options::top_p(&model));
    let sender = Sender {
        session: "ses_1",
        parent: ask["parent"].as_str(),
        message: "msg_1",
        project: None,
        client: "app",
        version: "local",
    };
    json!({
        "system": [text],
        "params": object(vec![
            ("temperature", temperature.map(number)),
            ("topP", top_p.map(number)),
            ("topK", options::top_k(&model).map(number)),
            ("maxOutputTokens", Some(number(model.max_output_tokens(ask["most"].as_f64())))),
            ("options", Some(options::resolve(&model, &choice).into())),
        ]),
        "headers": headers(&model, &sender, &Fields::new()),
    })
}

fn as_model(input: &Value) -> Value {
    let (model, config) = (model(input), fields(&input["config"]));
    let most = input["most"].as_f64();
    let reasoning = input["reasoning"].as_array().map(Vec::as_slice);
    let usable = history::usable(Some(&config), &model, most);
    let overflow = history::is_overflow(Some(&config), &input["tokens"], &model, most);
    let provider = fields(&input["provider"]);
    object(vec![
        ("named", Some(variants::from_name(&model).into())),
        (
            "listed",
            variants::from_catalog(reasoning, &model).map(Value::from),
        ),
        (
            "sent",
            Some(transform::provider_options(&model, &fields(&input["picked"])).into()),
        ),
        (
            "defaults",
            Some(options::defaults(&model, "ses_1", &provider).into()),
        ),
        ("usable", Some(json!(usable as i64))),
        ("overflow", Some(overflow.into())),
    ])
}

fn as_failure(input: &Value) -> Value {
    let message = input["message"].as_str().unwrap_or_default();
    let problem = match input["kind"].as_str().unwrap() {
        "aborted" => Problem::Aborted(message),
        "key" => Problem::MissingKey(message),
        "reset" => Problem::ConnectionReset {
            syscall: "read",
            message,
        },
        "zlib" => Problem::Decompression {
            aborted: input["aborted"] == true,
            message,
        },
        "headers" => Problem::HeaderTimeout(input["ms"].as_u64().unwrap()),
        "stream" => Problem::BrokenStream(message),
        "other" => Problem::Other(message),
        "event" => Problem::Event(&input["event"]),
        _ => Problem::Call(Call {
            message,
            url: input["url"].as_str().unwrap(),
            status: input["status"].as_u64().map(|status| status as u16),
            headers: input.get("headers"),
            body: input["body"].as_str(),
            retryable: input["retryable"] == true,
        }),
    };
    let checked = &input["checked"];
    let attempt = input["attempt"].as_u64().unwrap() as u32;
    let wait = retry::delay(attempt, checked, input["random"].as_f64().unwrap(), 0.0);
    object(vec![
        (
            "stored",
            Some(stored(input["provider"].as_str().unwrap(), &problem)),
        ),
        ("reason", retry::reason(checked).map(Value::from)),
        (
            "wait",
            Some(if wait.fract() == 0.0 {
                json!(wait as i64)
            } else {
                json!(wait)
            }),
        ),
    ])
}

#[test]
fn model_requests_match_the_shared_cases() {
    let shared = concat!(
        env!("CARGO_MANIFEST_DIR"),
        "/tests/fixtures/turn-cases.jsonl"
    );
    let file = std::env::var("CASES").unwrap_or_else(|_| shared.to_owned());
    let mut wrong = 0;
    for (index, line) in std::fs::read_to_string(file).unwrap().lines().enumerate() {
        let case: Value = serde_json::from_str(line).unwrap();
        let input = &case["input"];
        let kind = case["kind"].as_str().unwrap();
        let output = match kind {
            "messages" => {
                let most = input["options"]["toolOutputMaxChars"].as_u64();
                let options = messages::Options {
                    strip_media: input["options"]["stripMedia"] == true,
                    tool_output_max: most.map(|most| most as usize),
                };
                messages::to_model(&list(&input["stored"]), &model(input), options).into()
            }
            "transform" => {
                let settings = fields(&input["settings"]);
                transform::messages(list(&input["messages"]), &model(input), &settings).into()
            }
            "history" => as_history(input),
            "prepare" => as_prepared(input),
            "model" => as_model(input),
            "schema" => schema::for_model(&model(input), &input["schema"]),
            _ => as_failure(input),
        };
        let output = stringify(&output);
        if output != case["output"] {
            wrong += 1;
            if wrong <= 12 {
                println!(
                    "{index} {kind}\n  wanted {}\n  got    {output}\n  from   {input}",
                    case["output"].as_str().unwrap()
                );
            }
        }
    }
    assert_eq!(wrong, 0);
}
