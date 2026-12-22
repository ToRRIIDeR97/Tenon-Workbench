use rusqlite::types::Value as Cell;
use rusqlite::{params, Connection, OptionalExtension, Params};
use serde_json::{json, Value};
use tenon_engine::thread::accept_message;
use tenon_engine::thread::messages::{created, target, update, Target};

use super::sql::{
    self, cell, insert, number, stored_directory, stored_path, update_thread, Columns,
};
use super::{input, Data, Event, Result, StoreError};

const DEFAULT_HARNESS: &str = "opencode";

fn text<'a>(data: &'a Value, key: &str) -> &'a str {
    data[key].as_str().unwrap_or_default()
}

fn event_time(event: &Event) -> Cell {
    cell(&event.data["timestamp"])
}

fn thread_columns(info: &Value) -> Result<Columns> {
    let mut columns = vec![
        ("id", cell(&info["id"])),
        ("project_id", cell(&info["projectID"])),
        ("workspace_id", cell(&info["workspaceID"])),
        ("slug", cell(&info["slug"])),
        (
            "directory",
            stored_directory(text(info, "directory"))?.into(),
        ),
        ("title", cell(&info["title"])),
        ("version", cell(&info["version"])),
        ("revert", cell(&info["revert"])),
        ("time_created", cell(&info["time"]["created"])),
        ("time_updated", cell(&info["time"]["updated"])),
        ("time_archived", cell(&info["time"]["archived"])),
    ];
    if let Some(id) = info["revert"]["messageID"].as_str() {
        if !id.starts_with("msg_") {
            return Err(StoreError::InvalidRow {
                table: "session",
                id: id.to_owned(),
            });
        }
    }
    if let Some(path) = info["path"].as_str() {
        columns.push(("path", stored_path(path).into()));
    }
    let optional = [
        ("parent_id", &info["parentID"]),
        ("agent", &info["agent"]),
        ("model", &info["model"]),
        ("share_url", &info["share"]["url"]),
        ("summary_additions", &info["summary"]["additions"]),
        ("summary_deletions", &info["summary"]["deletions"]),
        ("summary_files", &info["summary"]["files"]),
        ("summary_diffs", &info["summary"]["diffs"]),
        ("metadata", &info["metadata"]),
        ("permission", &info["permission"]),
        ("time_compacting", &info["time"]["compacting"]),
    ];
    let present = optional.into_iter().filter(|(_, value)| !value.is_null());
    columns.extend(present.map(|(name, value)| (name, cell(value))));
    Ok(columns)
}

fn usage_columns(info: &Value) -> Columns {
    let tokens = &info["tokens"];
    let count = |value: &Value| number(value.as_f64().unwrap_or_default());
    vec![
        ("cost", count(&info["cost"])),
        ("tokens_input", count(&tokens["input"])),
        ("tokens_output", count(&tokens["output"])),
        ("tokens_reasoning", count(&tokens["reasoning"])),
        ("tokens_cache_read", count(&tokens["cache"]["read"])),
        ("tokens_cache_write", count(&tokens["cache"]["write"])),
    ]
}

fn add_usage(db: &Connection, thread_id: &str, part: &Value, sign: f64) -> Result<()> {
    if part["type"] != "step-finish" || part.get("cost").is_none() || part.get("tokens").is_none() {
        return Ok(());
    }
    let tokens = &part["tokens"];
    let count = |value: &Value| number(value.as_f64().unwrap_or_default() * sign);
    db.prepare_cached(
        "UPDATE session SET
           cost = cost + ?, tokens_input = tokens_input + ?, tokens_output = tokens_output + ?,
           tokens_reasoning = tokens_reasoning + ?, tokens_cache_read = tokens_cache_read + ?,
           tokens_cache_write = tokens_cache_write + ?
         WHERE id = ?",
    )?
    .execute(params![
        count(&part["cost"]),
        count(&tokens["input"]),
        count(&tokens["output"]),
        count(&tokens["reasoning"]),
        count(&tokens["cache"]["read"]),
        count(&tokens["cache"]["write"]),
        thread_id
    ])?;
    Ok(())
}

fn without(value: &Value, keys: &[&str]) -> Data {
    let mut data = value.as_object().cloned().unwrap_or_default();
    data.retain(|key, _| !keys.contains(&key.as_str()));
    data
}

fn thread_metadata(db: &Connection, thread_id: &str) -> Result<Option<Data>> {
    let row = db
        .query_row(
            "SELECT coalesce(metadata, '{}') FROM session WHERE id = ?",
            [thread_id],
            |row| sql::json(row, 0),
        )
        .optional()?;
    Ok(row.map(|value| without(&value, &[])))
}

fn save_metadata(db: &Connection, event: &Event, metadata: &Data, now: i64) -> Result<()> {
    let columns = vec![
        ("metadata", sql::text(metadata).into()),
        ("time_updated", now.into()),
    ];
    update_thread(db, &event.aggregate_id, columns)?;
    Ok(())
}

fn forget_continuations(metadata: &mut Data) {
    metadata.shift_remove("harnessContinuation");
    metadata.shift_remove("harnessContinuations");
}

struct Row {
    id: String,
    kind: String,
    data: Value,
}

fn find_message(db: &Connection, filter: &str, values: impl Params) -> Result<Option<Data>> {
    let statement = format!("SELECT id, type, data FROM session_message WHERE {filter}");
    let row = db
        .prepare_cached(&statement)?
        .query_row(values, |row| {
            Ok(Row {
                id: row.get(0)?,
                kind: row.get(1)?,
                data: sql::json(row, 2)?,
            })
        })
        .optional()?;
    row.map(|row| match read_message(row.id, row.kind, row.data)? {
        Value::Object(message) => Ok(message),
        _ => Ok(Data::new()),
    })
    .transpose()
}

pub fn read_message(id: String, kind: String, mut data: Value) -> Result<Value> {
    data["id"] = id.clone().into();
    data["type"] = kind.into();
    accept_message(data).ok_or(StoreError::InvalidRow {
        table: "session_message",
        id,
    })
}

struct Encoded {
    id: Cell,
    kind: Cell,
    created: Cell,
    data: String,
}

fn encode_message(message: Value) -> Result<Encoded> {
    let message = accept_message(message).ok_or(StoreError::InvalidRow {
        table: "session_message",
        id: String::new(),
    })?;
    Ok(Encoded {
        id: cell(&message["id"]),
        kind: cell(&message["type"]),
        created: cell(&message["time"]["created"]),
        data: sql::text(&without(&message, &["id", "type"])),
    })
}

fn update_messages(db: &Connection, event: &Event, now: i64) -> Result<()> {
    let thread_id = event.aggregate_id.as_str();
    let found = match target(event.kind, &event.data) {
        Some(Target::CurrentAssistant) => find_message(
            db,
            "session_id = ? AND type = 'assistant' ORDER BY seq DESC LIMIT 1",
            [thread_id],
        )?
        .filter(|message| message["time"].get("completed").is_none()),
        Some(Target::Assistant(id)) => find_message(
            db,
            "id = ? AND session_id = ? AND type = 'assistant'",
            [id, thread_id],
        )?,
        Some(Target::Shell(call_id)) => find_message(
            db,
            "session_id = ? AND type = 'shell' AND json_extract(data, '$.callID') = ? ORDER BY seq DESC LIMIT 1",
            [thread_id, call_id],
        )?,
        None => None,
    };
    if let Some(mut message) = found {
        update(event.kind, &event.data, &mut message);
        let row = encode_message(Value::Object(message))?;
        db.prepare_cached(
            "UPDATE session_message SET type = ?, time_created = ?, data = ?, time_updated = ?
             WHERE id = ? AND session_id = ?",
        )?
        .execute(params![
            row.kind,
            row.created,
            row.data,
            now,
            row.id,
            thread_id
        ])?;
    }
    if let Some(message) = created(event.kind, &event.data, event.metadata.as_ref()) {
        let row = encode_message(message)?;
        db.prepare_cached(
            "INSERT INTO session_message (id, session_id, type, seq, time_created, time_updated, data)
             VALUES (?, ?, ?, ?, ?, ?, ?)",
        )?
        .execute(params![
            row.id,
            thread_id,
            row.kind,
            event.seq,
            row.created,
            now,
            row.data
        ])?;
    }
    Ok(())
}

fn create_thread(db: &Connection, info: &Value, now: i64) -> Result<()> {
    let mut columns = thread_columns(info)?;
    columns.extend(usage_columns(info));
    if insert(db, "session", columns, "ON CONFLICT DO NOTHING")? == 0 {
        return Err(StoreError::ThreadExists);
    }
    if let Some(id) = info["workspaceID"].as_str() {
        db.execute(
            "UPDATE workspace SET time_used = ? WHERE id = ?",
            params![now, id],
        )?;
    }
    Ok(())
}

fn save_message(db: &Connection, info: &Value, now: i64) -> Result<()> {
    let columns = vec![
        ("id", cell(&info["id"])),
        ("session_id", cell(&info["sessionID"])),
        ("time_created", cell(&info["time"]["created"])),
        ("time_updated", now.into()),
        (
            "data",
            sql::text(&without(info, &["id", "sessionID"])).into(),
        ),
    ];
    let conflict =
        "ON CONFLICT (id) DO UPDATE SET data = excluded.data, time_updated = excluded.time_updated";
    insert(db, "message", columns, conflict)?;
    Ok(())
}

fn save_part(db: &Connection, event: &Event, now: i64) -> Result<()> {
    let part = &event.data["part"];
    let previous: Option<(String, Option<Value>)> = db
        .prepare_cached(
            "SELECT session_id, CASE WHEN json_extract(data, '$.type') = 'step-finish' THEN data END
             FROM part WHERE id = ?",
        )?
        .query_row([text(part, "id")], |row| {
            let finished = row.get_ref(1)? != rusqlite::types::ValueRef::Null;
            let data = finished.then(|| sql::json(row, 1)).transpose()?;
            Ok((row.get(0)?, data))
        })
        .optional()?;
    let data = without(part, &["id", "messageID", "sessionID"]);
    let columns = vec![
        ("id", cell(&part["id"])),
        ("message_id", cell(&part["messageID"])),
        ("session_id", cell(&part["sessionID"])),
        ("time_created", cell(&event.data["time"])),
        ("time_updated", now.into()),
        ("data", sql::text(&data).into()),
    ];
    let conflict =
        "ON CONFLICT (id) DO UPDATE SET data = excluded.data, time_updated = excluded.time_updated";
    insert(db, "part", columns, conflict)?;
    if let Some((thread_id, Some(previous))) = previous {
        add_usage(db, &thread_id, &previous, -1.0)?;
    }
    add_usage(db, text(part, "sessionID"), part, 1.0)
}

fn remove_parts(db: &Connection, event: &Event, column: &str, id: &str) -> Result<()> {
    let statement = format!("SELECT data FROM part WHERE {column} = ? AND session_id = ?");
    let parts: Vec<Value> = db
        .prepare_cached(&statement)?
        .query_map([id, &event.aggregate_id], |row| sql::json(row, 0))?
        .collect::<rusqlite::Result<_>>()?;
    for part in &parts {
        add_usage(db, &event.aggregate_id, part, -1.0)?;
    }
    Ok(())
}

fn switch_harness(db: &Connection, event: &Event, now: i64) -> Result<()> {
    let thread_id = &event.aggregate_id;
    let mut metadata = thread_metadata(db, thread_id)?
        .ok_or_else(|| StoreError::ThreadMissing(thread_id.clone()))?;
    metadata.shift_remove("harnessModel");
    let instance = &event.data["instanceID"];
    let current = metadata.get("harnessInstanceID").filter(|id| !id.is_null());
    let unchanged = current.map_or(instance == DEFAULT_HARNESS, |current| current == instance);
    let revision = metadata
        .get("harnessRevision")
        .and_then(Value::as_f64)
        .unwrap_or_default()
        + if unchanged { 0.0 } else { 1.0 };
    metadata.insert("harnessInstanceID".into(), instance.clone());
    if let Some(model) = event.data.get("model") {
        metadata.insert("harnessModel".into(), model.clone());
    }
    metadata.insert("harnessRevision".into(), revision.into());
    save_metadata(db, event, &metadata, now)
}

fn set_continuation(db: &Connection, event: &Event, now: i64) -> Result<()> {
    let thread_id = &event.aggregate_id;
    let mut metadata = thread_metadata(db, thread_id)?
        .ok_or_else(|| StoreError::ThreadMissing(thread_id.clone()))?;
    metadata.shift_remove("harnessContinuation");
    let mut continuations = metadata
        .get("harnessContinuations")
        .map(|value| without(value, &[]))
        .unwrap_or_default();
    let instance = event.data["instanceID"].as_str().unwrap_or_default();
    let continuation = &event.data["continuation"];
    let previous = continuations
        .get(instance)
        .filter(|previous| previous.get("nativeID") == Some(continuation));
    let last_seen = event
        .data
        .get("lastSeenMessageID")
        .or_else(|| previous?.get("lastSeenMessageID"))
        .filter(|id| id.is_string());
    let mut next = json!({ "nativeID": continuation });
    if let Some(id) = last_seen {
        next["lastSeenMessageID"] = id.clone();
    }
    continuations.insert(instance.to_owned(), next);
    metadata.insert("harnessContinuations".into(), continuations.into());
    save_metadata(db, event, &metadata, now)
}

fn commit_revert(db: &Connection, event: &Event) -> Result<()> {
    let thread_id = event.aggregate_id.as_str();
    let message_id = event.data["messageID"].as_str().unwrap_or_default();
    let boundary: Option<i64> = db
        .query_row(
            "SELECT seq FROM session_message WHERE session_id = ? AND id = ?",
            [thread_id, message_id],
            |row| row.get(0),
        )
        .optional()?;
    let mut columns = vec![("revert", Cell::Null), ("time_updated", event_time(event))];
    let Some(boundary) = boundary else {
        let staged: Option<Value> = db
            .query_row(
                "SELECT coalesce(revert, 'null') FROM session WHERE id = ?",
                [thread_id],
                |row| sql::json(row, 0),
            )
            .optional()?;
        if staged.is_some_and(|staged| staged["messageID"] == message_id) {
            update_thread(db, thread_id, columns)?;
        }
        return Ok(());
    };
    db.execute(
        "DELETE FROM session_message WHERE session_id = ? AND seq >= ?",
        params![thread_id, boundary],
    )?;
    db.execute(
        "DELETE FROM session_input WHERE session_id = ?1 AND (admitted_seq >= ?2 OR promoted_seq >= ?2)",
        params![thread_id, boundary],
    )?;
    let mut metadata = thread_metadata(db, thread_id)?.unwrap_or_default();
    forget_continuations(&mut metadata);
    columns.push(("metadata", sql::text(&metadata).into()));
    update_thread(db, thread_id, columns)?;
    Ok(())
}

fn finish_compaction(db: &Connection, event: &Event, now: i64) -> Result<()> {
    if event.data["reason"] != "manual" {
        return Ok(());
    }
    let present = db
        .query_row(
            "SELECT 1 FROM session WHERE id = ? AND metadata IS NOT NULL",
            [&event.aggregate_id],
            |_| Ok(()),
        )
        .optional()?;
    if present.is_none() {
        return Ok(());
    }
    let mut metadata = thread_metadata(db, &event.aggregate_id)?.unwrap_or_default();
    forget_continuations(&mut metadata);
    save_metadata(db, event, &metadata, now)
}

pub fn project(db: &Connection, event: &Event, now: i64) -> Result<()> {
    let data = &event.data;
    let thread_id = event.aggregate_id.as_str();
    let id = |key: &str| data[key].as_str().unwrap_or_default();
    let touch =
        || update_thread(db, thread_id, vec![("time_updated", event_time(event))]).map(|_| ());
    match event.kind {
        "session.created" => create_thread(db, &data["info"], now),
        "session.updated" => {
            update_thread(db, thread_id, thread_columns(&data["info"])?).map(|_| ())
        }
        "session.deleted" => {
            db.execute("DELETE FROM session WHERE id = ?", [thread_id])?;
            Ok(())
        }
        "message.updated" => save_message(db, &data["info"], now),
        "message.removed" => {
            remove_parts(db, event, "message_id", id("messageID"))?;
            db.execute(
                "DELETE FROM message WHERE id = ? AND session_id = ?",
                [id("messageID"), thread_id],
            )?;
            Ok(())
        }
        "message.part.updated" => save_part(db, event, now),
        "message.part.removed" => {
            remove_parts(db, event, "id", id("partID"))?;
            db.execute(
                "DELETE FROM part WHERE id = ? AND session_id = ?",
                [id("partID"), thread_id],
            )?;
            Ok(())
        }
        "session.next.agent.switched" | "session.next.model.switched" => {
            let column = if event.kind.ends_with("agent.switched") {
                "agent"
            } else {
                "model"
            };
            let columns = vec![(column, cell(&data[column])), ("time_updated", now.into())];
            update_thread(db, thread_id, columns)?;
            update_messages(db, event, now)
        }
        "session.next.harness.switched" => switch_harness(db, event, now),
        "session.next.harness.continuation.set" => set_continuation(db, event, now),
        "session.next.moved" => {
            let location = &data["location"];
            let directory = stored_directory(text(location, "directory"))?;
            let mut columns = vec![
                ("directory", directory.into()),
                ("workspace_id", cell(&location["workspaceID"])),
                ("time_updated", event_time(event)),
            ];
            if let Some(path) = data.get("subdirectory").and_then(Value::as_str) {
                columns.push(("path", stored_path(path).into()));
            }
            update_thread(db, thread_id, columns).map(|_| ())
        }
        "session.next.prompted" => {
            input::project_prompted(db, event)?;
            touch()?;
            update_messages(db, event, now)
        }
        "session.next.prompt.admitted" => input::project_admitted(db, event),
        "session.next.prompt.withdrawn" => {
            input::settle(db, event, "promoted_seq", event.seq.into())
        }
        "session.next.prompt.steered" => {
            input::settle(db, event, "delivery", "steer".to_owned().into())
        }
        "session.next.step.ended" => {
            update_messages(db, event, now)?;
            if data["finish"] == "tool-calls" {
                return Ok(());
            }
            touch()
        }
        "session.next.compaction.ended" => {
            update_messages(db, event, now)?;
            finish_compaction(db, event, now)
        }
        "session.next.revert.staged" | "session.next.revert.cleared" => {
            let revert = data.get("revert").map_or(Cell::Null, cell);
            let columns = vec![("revert", revert), ("time_updated", event_time(event))];
            update_thread(db, thread_id, columns).map(|_| ())
        }
        "session.next.revert.committed" => commit_revert(db, event),
        _ => update_messages(db, event, now),
    }
}
