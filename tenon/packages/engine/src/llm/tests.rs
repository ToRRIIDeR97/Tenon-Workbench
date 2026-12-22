use serde::Deserialize;

use super::*;

#[derive(Deserialize)]
struct Case {
    name: String,
    protocol: String,
    store: Option<bool>,
    frames: Vec<String>,
    events: Value,
    fault: Option<Value>,
}

fn decoded(case: &Case) -> (Value, Option<Value>) {
    let protocol = Protocol::from_id(&case.protocol).unwrap();
    let mut decoder = Decoder::new(protocol, case.store);
    let mut events = Vec::new();
    let mut fault = None;
    for frame in &case.frames {
        match decoder.frame(frame) {
            Ok(found) => events.extend(found),
            Err(Fault::Event) => fault = Some(json!("event")),
            Err(Fault::Output { message, raw }) => {
                fault = Some(object([
                    ("message", Some(&json!(message))),
                    ("raw", raw.map(Value::from).as_ref()),
                ]));
            }
        }
        if fault.is_some() || decoder.done() {
            break;
        }
    }
    if fault.is_none() {
        events.extend(decoder.halt());
    }
    (serde_json::to_value(events).unwrap(), fault)
}

pub fn whole_numbers(value: &mut Value) {
    match value {
        Value::Number(number) => {
            let float = number.as_f64().unwrap();
            if float.fract() == 0.0 && float.abs() < 1e15 {
                *value = json!(float as i64);
            }
        }
        Value::Array(items) => items.iter_mut().for_each(whole_numbers),
        Value::Object(map) => map.values_mut().for_each(whole_numbers),
        _ => {}
    }
}

fn assert_cases(source: &str) -> usize {
    let mut count = 0;
    for line in source.lines().filter(|line| !line.is_empty()) {
        let mut case: Case = serde_json::from_str(line).unwrap();
        let (mut events, fault) = decoded(&case);
        whole_numbers(&mut events);
        whole_numbers(&mut case.events);
        assert_eq!(events, case.events, "{}", case.name);
        assert_eq!(fault, case.fault, "{}", case.name);
        count += 1;
    }
    count
}

#[test]
fn decodes_streams_like_the_typescript_protocols() {
    let source = include_str!("../../../llm/test/fixtures/decoded-streams.jsonl");
    assert!(assert_cases(source) > 100);
}

#[test]
fn replaces_only_lone_surrogates() {
    let parsed = |source: &str| parse(source).unwrap();
    assert_eq!(parsed(r#""\ud83d\ude00 \\ud83d""#), json!("😀 \\ud83d"));
    assert_eq!(
        parsed(r#""\ud83dx\ude00\ud83d\u0041""#),
        json!("\u{fffd}x\u{fffd}\u{fffd}A")
    );
    assert!(parse("\"\\").is_none());
}

#[derive(Deserialize)]
struct ChunkCase {
    name: String,
    protocol: String,
    chunks: Vec<String>,
    frames: Vec<String>,
    fault: Option<String>,
}

fn assert_framed(source: &str) -> usize {
    const UNDECODABLE: &str = "Failed to decode Bedrock Converse event-stream frame: ";
    let mut count = 0;
    for line in source.lines() {
        let case: ChunkCase = serde_json::from_str(line).unwrap();
        let mut framing = Protocol::from_id(&case.protocol).unwrap().framing();
        let mut frames = Vec::new();
        let mut fault = None;
        for chunk in &case.chunks {
            let bytes: Vec<u8> = (0..chunk.len())
                .step_by(2)
                .map(|at| u8::from_str_radix(&chunk[at..at + 2], 16).unwrap())
                .collect();
            match framing.feed(&bytes) {
                Ok(found) => frames.extend(found),
                Err(Fault::Output { message, .. }) => {
                    fault = Some(message);
                    break;
                }
                Err(Fault::Event) => unreachable!(),
            }
        }
        let opened = |frames: &[String]| -> Vec<Value> {
            let open = |frame: &String| parse(frame).filter(Value::is_object);
            let frames = frames.iter();
            frames
                .map(|frame| open(frame).unwrap_or(json!(frame)))
                .collect()
        };
        assert_eq!(opened(&frames), opened(&case.frames), "{}", case.name);
        let known = |fault: Option<String>| {
            fault.map(|fault| match fault.starts_with(UNDECODABLE) {
                true => UNDECODABLE.to_owned(),
                false => fault,
            })
        };
        assert_eq!(known(fault), known(case.fault), "{}", case.name);
        count += 1;
    }
    count
}

#[test]
fn frames_streams_like_the_typescript_protocols() {
    let source = include_str!("../../../llm/test/fixtures/framed-streams.jsonl");
    assert!(assert_framed(source) > 100);
}
