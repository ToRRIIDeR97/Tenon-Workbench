use std::collections::BTreeMap;

use rusqlite::Connection;
use serde::Deserialize;
use serde_json::{json, Value};
use tenon_agent::store::input::{Delivery, Input, InputState};
use tenon_agent::store::{Event, Owner, Publish, Result, Store, StoreError, Stored};
use tenon_engine::json::stringify;

#[derive(Deserialize)]
struct Setup {
    schema: Vec<String>,
    dumps: BTreeMap<String, String>,
}

#[derive(Deserialize)]
struct Case {
    steps: Vec<Value>,
    results: Vec<Value>,
    tables: BTreeMap<String, String>,
}

fn text<'a>(value: &'a Value, key: &str) -> &'a str {
    value[key].as_str().unwrap_or_default()
}

fn delivery(name: &str) -> Delivery {
    match name {
        "steer" => Delivery::Steer,
        _ => Delivery::Queue,
    }
}

fn state(state: InputState) -> Value {
    match state {
        InputState::Pending(delivery) => delivery.name(),
        InputState::Started => "started",
        InputState::Withdrawn => "withdrawn",
        InputState::Missing => "missing",
    }
    .into()
}

fn describe(input: &Input) -> Value {
    json!([
        input.id,
        input.thread_id,
        stringify(&input.prompt),
        input.delivery.name(),
        input.admitted_seq,
        input.promoted_seq,
        input.time_created
    ])
}

fn stored(event: &Value) -> Stored {
    Stored {
        id: text(event, "id").into(),
        kind: text(event, "type").into(),
        aggregate_id: text(event, "aggregateID").into(),
        seq: event["seq"].as_i64().unwrap(),
        data: event["data"].clone(),
    }
}

fn describe_event(event: Event) -> Value {
    let id = if event.id.starts_with("evt_case") {
        &event.id
    } else {
        "evt"
    };
    let kind = format!("{}.{}", event.kind, event.version);
    json!([id, kind, event.seq, stringify(&Value::Object(event.data))])
}

fn perform(store: &mut Store, step: &Value) -> Result<Value> {
    let now = step["now"].as_i64().unwrap();
    let thread_id = text(step, "sessionID");
    let id = text(step, "id");
    Ok(match text(step, "op") {
        "publish" => {
            let options = Publish {
                id: Some(id.into()),
                metadata: step.get("metadata").and_then(Value::as_object).cloned(),
                commit: None,
            };
            let event = store.publish(text(step, "type"), step["data"].clone(), options, now)?;
            event.seq.into()
        }
        "replay" => {
            let owner = Owner {
                id: step.get("ownerID").and_then(Value::as_str),
                strict: step["strictOwner"] == true,
            };
            let events = step["events"].as_array().unwrap().iter().map(stored);
            store.replay_all(events.collect(), owner, now)?;
            Value::Null
        }
        "admit" => {
            let delivery = delivery(text(step, "delivery"));
            describe(&store.admit_input(thread_id, id, &step["prompt"], delivery, now)?)
        }
        "promoteSteers" => {
            let cutoff = step["cutoff"].as_i64().unwrap();
            store.promote_steers(thread_id, cutoff, now)?.into()
        }
        "promoteNextQueued" => store.promote_next_queued(thread_id, now)?.into(),
        "withdraw" => state(store.withdraw_input(thread_id, id, now)?),
        "steer" => state(store.steer_input(thread_id, id, now)?),
        "state" => state(store.input_state(thread_id, id)?),
        "pending" => {
            let list = |delivery| -> Result<Vec<Value>> {
                let inputs = store.pending_inputs(thread_id, delivery)?;
                Ok(inputs.iter().map(describe).collect())
            };
            let mut threads = store.threads_with_queued_input()?;
            threads.sort();
            json!({
                "steers": list(Delivery::Steer)?,
                "queued": list(Delivery::Queue)?,
                "has": [
                    store.has_pending_input(thread_id, Delivery::Steer)?,
                    store.has_pending_input(thread_id, Delivery::Queue)?,
                ],
                "threads": threads,
            })
        }
        "context" => {
            let entries = match step.get("baseline") {
                Some(baseline) => store.context_after(thread_id, baseline.as_i64())?,
                None => store.context(thread_id)?,
            };
            let messages = entries.iter().map(|entry| stringify(&entry.message));
            messages.collect::<Vec<_>>().into()
        }
        "read" => {
            let after = step["after"].as_i64().unwrap();
            let events = store.read_after(thread_id, after, None)?;
            events.into_iter().map(describe_event).collect()
        }
        "claim" => {
            store.claim(thread_id, text(step, "ownerID"))?;
            Value::Null
        }
        "remove" => {
            store.remove(thread_id)?;
            Value::Null
        }
        op => panic!("unknown step {op}"),
    })
}

fn reason(error: StoreError) -> String {
    match error {
        StoreError::InvalidEvent { kind, message } if !message.starts_with("Invalid data") => {
            format!("event {kind}: {message}")
        }
        StoreError::InputConflict(id) => format!("conflict {id}"),
        StoreError::ThreadExists => "exists".into(),
        _ => "failed".into(),
    }
}

fn dump(store: &Store, statement: &str) -> String {
    let mut query = store.connection().prepare(statement).unwrap();
    let rows = query.query_map([], |row| row.get::<_, String>(0)).unwrap();
    rows.map(std::result::Result::unwrap)
        .collect::<Vec<_>>()
        .join("\n")
}

fn assert_cases(source: &str) -> usize {
    let mut lines = source.lines();
    let setup: Setup = serde_json::from_str(lines.next().unwrap()).unwrap();
    let mut count = 0;
    for (index, line) in lines.enumerate() {
        let case: Case = serde_json::from_str(line).unwrap();
        let mut store = Store::new(Connection::open_in_memory().unwrap()).unwrap();
        for statement in &setup.schema {
            store.connection().execute(statement, []).unwrap();
        }
        for (step, expected) in case.steps.iter().zip(&case.results) {
            let result = perform(&mut store, step);
            let shown = format!("{result:?}");
            let result = match result {
                Ok(value) => json!({ "ok": value }),
                Err(error) => json!({ "error": reason(error) }),
            };
            assert_eq!(&result, expected, "case {index} step {step}\n{shown}");
            count += 1;
        }
        for (table, statement) in &setup.dumps {
            let rows = dump(&store, statement);
            for (row, expected) in rows.lines().zip(case.tables[table].lines()) {
                assert_eq!(row, expected, "case {index} table {table}");
            }
            assert_eq!(rows, case.tables[table], "case {index} table {table}");
        }
    }
    count
}

#[test]
fn stores_thread_events_like_the_server() {
    let source = include_str!("../../core/test/fixtures/thread-events.jsonl");
    assert!(assert_cases(source) >= 700);
}

#[test]
fn undoes_an_event_when_its_commit_step_fails() {
    let source = include_str!("../../core/test/fixtures/thread-events.jsonl");
    let mut lines = source.lines();
    let setup: Setup = serde_json::from_str(lines.next().unwrap()).unwrap();
    let case: Case = serde_json::from_str(lines.next().unwrap()).unwrap();
    let mut store = Store::new(Connection::open_in_memory().unwrap()).unwrap();
    for statement in &setup.schema {
        store.connection().execute(statement, []).unwrap();
    }
    perform(&mut store, &case.steps[0]).unwrap();
    let data = json!({
        "timestamp": 1, "sessionID": "ses_one", "messageID": "msg_note", "text": "note"
    });
    let mut publish = |fail: bool| {
        let commit = |db: &rusqlite::Transaction, seq: i64| {
            assert_eq!(seq, 1);
            db.execute("UPDATE session SET title = 'saved'", [])?;
            if fail {
                return Err(StoreError::RelativePath);
            }
            Ok(())
        };
        let options = Publish {
            commit: Some(&commit),
            ..Publish::default()
        };
        let published = store.publish("session.next.context.updated", data.clone(), options, 2);
        let title: String = store
            .connection()
            .query_row("SELECT title FROM session", [], |row| row.get(0))
            .unwrap();
        let count = store.context("ses_one").unwrap().len();
        (
            published.is_ok(),
            title == "saved",
            count,
            store.latest_sequence("ses_one").unwrap(),
        )
    };
    assert_eq!(publish(true), (false, false, 0, 0));
    assert_eq!(publish(false), (true, true, 1, 1));
}
