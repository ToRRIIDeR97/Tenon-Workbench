use rusqlite::types::Value as Cell;
use rusqlite::{params, Connection, OptionalExtension, Params, Row};
use serde_json::{json, Value};
use tenon_engine::json::stringify;
use tenon_engine::thread::accept_prompt;

use super::sql::{self, cell, insert};
use super::{Event, Publish, Result, Store, StoreError};

const COLUMNS: &str =
    "id, session_id, prompt, delivery, admitted_seq, promoted_seq, time_created FROM session_input";
const PENDING: &str = "session_id = ? AND promoted_seq IS NULL AND delivery = ?";

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Delivery {
    Steer,
    Queue,
}

impl Delivery {
    pub fn name(self) -> &'static str {
        match self {
            Delivery::Steer => "steer",
            Delivery::Queue => "queue",
        }
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum InputState {
    Pending(Delivery),
    Started,
    Withdrawn,
    Missing,
}

#[derive(Clone, Debug, PartialEq)]
pub struct Input {
    pub id: String,
    pub thread_id: String,
    pub prompt: Value,
    pub delivery: Delivery,
    pub admitted_seq: i64,
    pub promoted_seq: Option<i64>,
    pub time_created: i64,
}

impl Input {
    pub fn matches(&self, thread_id: &str, prompt: &Value, delivery: Delivery) -> bool {
        self.delivery == delivery && self.holds(thread_id, prompt)
    }

    fn holds(&self, thread_id: &str, prompt: &Value) -> bool {
        self.thread_id == thread_id && stringify(&self.prompt) == stringify(prompt)
    }

    fn projects(&self, event: &Event) -> bool {
        self.holds(&event.aggregate_id, &event.data["prompt"])
            && event.data["timestamp"].as_f64() == Some(self.time_created as f64)
    }
}

fn read(row: &Row) -> rusqlite::Result<Input> {
    Ok(Input {
        id: row.get(0)?,
        thread_id: row.get(1)?,
        prompt: sql::json(row, 2)?,
        delivery: match row.get_ref(3)?.as_str()? {
            "steer" => Delivery::Steer,
            _ => Delivery::Queue,
        },
        admitted_seq: row.get(4)?,
        promoted_seq: row.get(5)?,
        time_created: row.get(6)?,
    })
}

fn select(db: &Connection, filter: &str, values: impl Params) -> Result<Vec<Input>> {
    let statement = format!("SELECT {COLUMNS} WHERE {filter}");
    let mut query = db.prepare_cached(&statement)?;
    let rows = query.query_map(values, read)?;
    rows.map(|row| {
        let mut input = row?;
        input.prompt = accept_prompt(input.prompt).ok_or_else(|| StoreError::InvalidRow {
            table: "session_input",
            id: input.id.clone(),
        })?;
        Ok(input)
    })
    .collect()
}

fn find(db: &Connection, id: &str) -> Result<Option<Input>> {
    Ok(select(db, "id = ?", [id])?.pop())
}

fn has_message(db: &Connection, id: &str) -> Result<bool> {
    let found = db
        .query_row("SELECT 1 FROM session_message WHERE id = ?", [id], |_| {
            Ok(())
        })
        .optional()?;
    Ok(found.is_some())
}

fn message_id(event: &Event) -> &str {
    event.data["messageID"].as_str().unwrap_or_default()
}

fn conflict(event: &Event) -> StoreError {
    StoreError::InputConflict(message_id(event).to_owned())
}

fn add(db: &Connection, event: &Event, promoted: Option<i64>, on_conflict: &str) -> Result<usize> {
    let columns = vec![
        ("id", cell(&event.data["messageID"])),
        ("session_id", event.aggregate_id.clone().into()),
        ("prompt", stringify(&event.data["prompt"]).into()),
        ("delivery", cell(&event.data["delivery"])),
        ("admitted_seq", event.seq.into()),
        ("promoted_seq", promoted.into()),
        ("time_created", cell(&event.data["timestamp"])),
    ];
    insert(db, "session_input", columns, on_conflict)
}

pub(super) fn project_admitted(db: &Connection, event: &Event) -> Result<()> {
    if has_message(db, message_id(event))? || add(db, event, None, "ON CONFLICT DO NOTHING")? == 0 {
        return Err(conflict(event));
    }
    Ok(())
}

pub(super) fn project_prompted(db: &Connection, event: &Event) -> Result<()> {
    let id = message_id(event);
    db.execute(
        "UPDATE session_input SET promoted_seq = ?
         WHERE id = ? AND session_id = ? AND promoted_seq IS NULL",
        params![event.seq, id, event.aggregate_id],
    )?;
    match find(db, id)? {
        Some(input) if input.projects(event) && input.promoted_seq == Some(event.seq) => Ok(()),
        Some(_) => Err(conflict(event)),
        None => add(db, event, Some(event.seq), "").map(|_| ()),
    }
}

pub(super) fn settle(db: &Connection, event: &Event, column: &str, value: Cell) -> Result<()> {
    let statement = format!(
        "UPDATE session_input SET {column} = ?
         WHERE id = ? AND session_id = ? AND promoted_seq IS NULL AND delivery = 'queue'"
    );
    let changed = db.execute(
        &statement,
        params![value, message_id(event), event.aggregate_id],
    )?;
    if changed == 0 {
        return Err(conflict(event));
    }
    Ok(())
}

impl Store {
    pub fn find_input(&self, id: &str) -> Result<Option<Input>> {
        find(&self.db, id)
    }

    pub fn admit_input(
        &mut self,
        thread_id: &str,
        id: &str,
        prompt: &Value,
        delivery: Delivery,
        now: i64,
    ) -> Result<Input> {
        if let Some(existing) = self.find_input(id)? {
            return Ok(existing);
        }
        let data = json!({
            "timestamp": now,
            "sessionID": thread_id,
            "messageID": id,
            "prompt": prompt,
            "delivery": delivery.name(),
        });
        let published = self.publish(
            "session.next.prompt.admitted",
            data,
            Publish::default(),
            now,
        );
        let stored = self.find_input(id)?;
        match (stored, published) {
            (Some(input), _) => Ok(input),
            (None, Err(error)) => Err(error),
            (None, Ok(_)) => Err(StoreError::InputConflict(id.to_owned())),
        }
    }

    pub fn has_pending_input(&self, thread_id: &str, delivery: Delivery) -> Result<bool> {
        let statement = format!("SELECT 1 FROM session_input WHERE {PENDING} LIMIT 1");
        let found = self
            .db
            .query_row(&statement, [thread_id, delivery.name()], |_| Ok(()))
            .optional()?;
        Ok(found.is_some())
    }

    pub fn pending_inputs(&self, thread_id: &str, delivery: Delivery) -> Result<Vec<Input>> {
        select(
            &self.db,
            &format!("{PENDING} ORDER BY admitted_seq"),
            [thread_id, delivery.name()],
        )
    }

    pub fn threads_with_queued_input(&self) -> Result<Vec<String>> {
        let mut query = self.db.prepare_cached(
            "SELECT DISTINCT session_id FROM session_input
             WHERE promoted_seq IS NULL AND delivery = 'queue'",
        )?;
        let rows = query.query_map([], |row| row.get(0))?;
        Ok(rows.collect::<rusqlite::Result<_>>()?)
    }

    pub fn promote_steers(&mut self, thread_id: &str, cutoff: i64, now: i64) -> Result<usize> {
        let mut inputs = self.pending_inputs(thread_id, Delivery::Steer)?;
        inputs.retain(|input| input.admitted_seq <= cutoff);
        for input in &inputs {
            self.promote(input, now)?;
        }
        Ok(inputs.len())
    }

    pub fn promote_next_queued(&mut self, thread_id: &str, now: i64) -> Result<bool> {
        let inputs = self.pending_inputs(thread_id, Delivery::Queue)?;
        let Some(input) = inputs.first() else {
            return Ok(false);
        };
        self.promote(input, now)?;
        Ok(true)
    }

    fn promote(&mut self, input: &Input, now: i64) -> Result<()> {
        let data = json!({
            "timestamp": input.time_created,
            "sessionID": input.thread_id,
            "messageID": input.id,
            "prompt": input.prompt,
            "delivery": input.delivery.name(),
        });
        match self.publish("session.next.prompted", data, Publish::default(), now) {
            Err(error @ StoreError::InputConflict(_)) => {
                let stored = self.find_input(&input.id)?;
                if stored.is_some_and(|stored| stored.promoted_seq.is_some()) {
                    Ok(())
                } else {
                    Err(error)
                }
            }
            result => result.map(|_| ()),
        }
    }

    pub fn input_state(&self, thread_id: &str, id: &str) -> Result<InputState> {
        let input = self.find_input(id)?;
        let Some(input) = input.filter(|input| input.thread_id == thread_id) else {
            return Ok(InputState::Missing);
        };
        if input.promoted_seq.is_none() {
            return Ok(InputState::Pending(input.delivery));
        }
        Ok(if has_message(&self.db, id)? {
            InputState::Started
        } else {
            InputState::Withdrawn
        })
    }

    pub fn withdraw_input(&mut self, thread_id: &str, id: &str, now: i64) -> Result<InputState> {
        self.change_queued(
            thread_id,
            id,
            "session.next.prompt.withdrawn",
            InputState::Withdrawn,
            now,
        )
    }

    pub fn steer_input(&mut self, thread_id: &str, id: &str, now: i64) -> Result<InputState> {
        self.change_queued(
            thread_id,
            id,
            "session.next.prompt.steered",
            InputState::Pending(Delivery::Steer),
            now,
        )
    }

    fn change_queued(
        &mut self,
        thread_id: &str,
        id: &str,
        kind: &str,
        next: InputState,
        now: i64,
    ) -> Result<InputState> {
        let state = self.input_state(thread_id, id)?;
        if state != InputState::Pending(Delivery::Queue) {
            return Ok(state);
        }
        let data = json!({ "timestamp": now, "sessionID": thread_id, "messageID": id });
        match self.publish(kind, data, Publish::default(), now) {
            Ok(_) => Ok(next),
            Err(StoreError::InputConflict(_)) => self.input_state(thread_id, id),
            Err(error) => Err(error),
        }
    }
}
