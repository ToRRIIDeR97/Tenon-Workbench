pub mod context;
pub mod history;
pub mod input;
mod projector;
mod sql;

use std::fmt;
use std::time::Duration;

use rusqlite::{params, Connection, OptionalExtension, Transaction, TransactionBehavior};
use serde_json::{Map, Value};
use tenon_engine::thread::{latest, stored, Definition};

use crate::ids;

pub type Data = Map<String, Value>;
pub type Commit<'a> = dyn Fn(&Transaction, i64) -> Result<()> + 'a;

#[derive(Debug)]
pub enum StoreError {
    InvalidEvent { kind: String, message: String },
    InvalidRow { table: &'static str, id: String },
    ThreadExists,
    ThreadMissing(String),
    InputConflict(String),
    ContextBlocked(Vec<&'static str>),
    RelativePath,
    Sql(rusqlite::Error),
}

pub type Result<T> = std::result::Result<T, StoreError>;

impl From<rusqlite::Error> for StoreError {
    fn from(error: rusqlite::Error) -> Self {
        StoreError::Sql(error)
    }
}

impl fmt::Display for StoreError {
    fn fmt(&self, out: &mut fmt::Formatter) -> fmt::Result {
        match self {
            StoreError::InvalidEvent { message, .. } => out.write_str(message),
            StoreError::InvalidRow { table, id } => write!(out, "Invalid {table} row {id}"),
            StoreError::ThreadExists => out.write_str("Thread already exists"),
            StoreError::ThreadMissing(id) => write!(out, "Thread not found: {id}"),
            StoreError::InputConflict(id) => write!(out, "Input {id} changed state"),
            StoreError::ContextBlocked(keys) => write!(
                out,
                "System context initialization blocked by unavailable sources: {}",
                keys.join(", ")
            ),
            StoreError::RelativePath => out.write_str("Path is not absolute"),
            StoreError::Sql(error) => error.fmt(out),
        }
    }
}

impl std::error::Error for StoreError {}

fn invalid(kind: &str, message: impl Into<String>) -> StoreError {
    StoreError::InvalidEvent {
        kind: kind.to_owned(),
        message: message.into(),
    }
}

#[derive(Clone, Debug, PartialEq)]
pub struct Event {
    pub id: String,
    pub kind: &'static str,
    pub version: u32,
    pub aggregate_id: String,
    pub seq: i64,
    pub data: Data,
    pub metadata: Option<Data>,
}

#[derive(Default)]
pub struct Publish<'a> {
    pub id: Option<String>,
    pub metadata: Option<Data>,
    pub commit: Option<&'a Commit<'a>>,
}

pub struct Stored {
    pub id: String,
    pub kind: String,
    pub aggregate_id: String,
    pub seq: i64,
    pub data: Value,
}

#[derive(Clone, Copy, Default)]
pub struct Owner<'a> {
    pub id: Option<&'a str>,
    pub strict: bool,
}

struct Replay<'a> {
    seq: i64,
    owner: Owner<'a>,
}

pub struct Store {
    db: Connection,
}

fn same(left: &Value, right: &Value) -> bool {
    match (left, right) {
        (Value::Number(left), Value::Number(right)) => left.as_f64() == right.as_f64(),
        (Value::Array(left), Value::Array(right)) => {
            left.len() == right.len()
                && left
                    .iter()
                    .zip(right)
                    .all(|(left, right)| same(left, right))
        }
        (Value::Object(left), Value::Object(right)) => {
            left.len() == right.len()
                && left
                    .iter()
                    .all(|(key, left)| right.get(key).is_some_and(|right| same(left, right)))
        }
        _ => left == right,
    }
}

fn named(owner: Option<&str>) -> Option<&str> {
    owner.filter(|owner| !owner.is_empty())
}

fn already_stored(db: &Connection, event: &Event) -> Result<bool> {
    let row: Option<(String, String, String)> = db
        .query_row(
            "SELECT id, type, data FROM event WHERE aggregate_id = ? AND seq = ?",
            params![event.aggregate_id, event.seq],
            |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?)),
        )
        .optional()?;
    let Some((id, kind, data)) = row else {
        return Ok(false);
    };
    Ok(id == event.id
        && kind == format!("{}.{}", event.kind, event.version)
        && serde_json::from_str::<Value>(&data)
            .is_ok_and(|data| same(&data, &Value::Object(event.data.clone()))))
}

impl Store {
    pub fn new(db: Connection) -> Result<Self> {
        db.busy_timeout(Duration::from_secs(5))?;
        db.execute_batch("PRAGMA foreign_keys = ON")?;
        Ok(Self { db })
    }

    pub fn connection(&self) -> &Connection {
        &self.db
    }

    pub fn latest_sequence(&self, aggregate_id: &str) -> Result<i64> {
        let seq = self
            .db
            .query_row(
                "SELECT seq FROM event_sequence WHERE aggregate_id = ?",
                [aggregate_id],
                |row| row.get(0),
            )
            .optional()?;
        Ok(seq.unwrap_or(-1))
    }

    pub fn publish(
        &mut self,
        kind: &str,
        data: Value,
        options: Publish,
        now: i64,
    ) -> Result<Event> {
        let definition = latest(kind)
            .ok_or_else(|| invalid(kind, format!("Unknown durable event type {kind}")))?;
        let event = decode(
            definition,
            options.id.unwrap_or_else(|| ids::ascending("evt")),
            data,
            options.metadata,
        )?;
        let kind = event.kind;
        self.append(event, None, options.commit, now)?
            .ok_or_else(|| invalid(kind, "Event was not stored"))
    }

    pub fn replay(
        &mut self,
        stored_event: Stored,
        owner: Owner,
        now: i64,
    ) -> Result<Option<Event>> {
        let kind = &stored_event.kind;
        let definition = stored(kind)
            .ok_or_else(|| invalid(kind, format!("Unknown durable event type {kind}")))?;
        let event = decode(definition, stored_event.id, stored_event.data, None)?;
        if event.aggregate_id != stored_event.aggregate_id {
            return Err(invalid(
                event.kind,
                format!(
                    "Aggregate mismatch: expected {}, got {}",
                    stored_event.aggregate_id, event.aggregate_id
                ),
            ));
        }
        let replay = Replay {
            seq: stored_event.seq,
            owner,
        };
        self.append(event, Some(replay), None, now)
    }

    pub fn replay_all(
        &mut self,
        events: Vec<Stored>,
        owner: Owner,
        now: i64,
    ) -> Result<Vec<Event>> {
        let Some(first) = events.first() else {
            return Ok(Vec::new());
        };
        if events
            .iter()
            .any(|event| event.aggregate_id != first.aggregate_id)
        {
            return Err(invalid(
                &first.kind,
                "Replay events must belong to the same aggregate",
            ));
        }
        for (index, event) in events.iter().enumerate() {
            let seq = first.seq + index as i64;
            if event.seq != seq {
                return Err(invalid(
                    &event.kind,
                    format!(
                        "Replay sequence mismatch at index {index}: expected {seq}, got {}",
                        event.seq
                    ),
                ));
            }
        }
        let mut accepted = Vec::new();
        for event in events {
            accepted.extend(self.replay(event, owner, now)?);
        }
        Ok(accepted)
    }

    pub fn read_after(
        &self,
        aggregate_id: &str,
        after: i64,
        limit: Option<usize>,
    ) -> Result<Vec<Event>> {
        let mut query = self.db.prepare_cached(
            "SELECT id, type, seq, data FROM event WHERE aggregate_id = ? AND seq > ? ORDER BY seq LIMIT ?",
        )?;
        let limit = limit.map_or(-1, |limit| limit as i64);
        let rows = query.query_map(params![aggregate_id, after, limit], |row| {
            Ok(Stored {
                id: row.get(0)?,
                kind: row.get(1)?,
                aggregate_id: aggregate_id.to_owned(),
                seq: row.get(2)?,
                data: sql::json(row, 3)?,
            })
        })?;
        rows.map(|row| {
            let row = row?;
            let definition = stored(&row.kind).ok_or_else(|| {
                invalid(
                    &row.kind,
                    format!("Unknown durable event type {}", row.kind),
                )
            })?;
            let mut event = decode(definition, row.id, row.data, None)?;
            event.aggregate_id = row.aggregate_id;
            event.seq = row.seq;
            Ok(event)
        })
        .collect()
    }

    pub fn remove(&mut self, aggregate_id: &str) -> Result<()> {
        let transaction = self.db.transaction()?;
        for statement in [
            "DELETE FROM event_sequence WHERE aggregate_id = ?",
            "DELETE FROM event WHERE aggregate_id = ?",
        ] {
            transaction.execute(statement, [aggregate_id])?;
        }
        Ok(transaction.commit()?)
    }

    pub fn claim(&self, aggregate_id: &str, owner_id: &str) -> Result<()> {
        self.db.execute(
            "UPDATE event_sequence SET owner_id = ? WHERE aggregate_id = ?",
            [owner_id, aggregate_id],
        )?;
        Ok(())
    }

    fn append(
        &mut self,
        mut event: Event,
        replay: Option<Replay>,
        commit: Option<&Commit>,
        now: i64,
    ) -> Result<Option<Event>> {
        let db = self
            .db
            .transaction_with_behavior(TransactionBehavior::Immediate)?;
        let row: Option<(i64, Option<String>)> = db
            .query_row(
                "SELECT seq, owner_id FROM event_sequence WHERE aggregate_id = ?",
                [&event.aggregate_id],
                |row| Ok((row.get(0)?, row.get(1)?)),
            )
            .optional()?;
        let latest = row.as_ref().map_or(-1, |row| row.0);
        let owner = row.and_then(|row| row.1);
        event.seq = latest + 1;
        let mut claimed = None;
        if let Some(Replay {
            seq,
            owner: replayer,
        }) = replay
        {
            let fenced = named(owner.as_deref()).filter(|owner| Some(*owner) != replayer.id);
            claimed = replayer.id;
            if let Some(expected) = fenced.filter(|_| replayer.strict) {
                return Err(invalid(
                    event.kind,
                    format!(
                        "Replay owner mismatch for aggregate {}: expected {expected}, got {}",
                        event.aggregate_id,
                        replayer.id.unwrap_or("none")
                    ),
                ));
            }
            event.seq = seq;
            if seq <= latest {
                if !already_stored(&db, &event)? {
                    return Err(invalid(
                        event.kind,
                        format!(
                            "Replay diverged at aggregate {} sequence {seq}",
                            event.aggregate_id
                        ),
                    ));
                }
                if let Some(id) = named(replayer.id).filter(|_| owner.is_none()) {
                    db.execute(
                        "UPDATE event_sequence SET owner_id = ? WHERE aggregate_id = ?",
                        [id, &event.aggregate_id],
                    )?;
                    db.commit()?;
                }
                return Ok(None);
            }
            if fenced.is_some() {
                return Ok(None);
            }
            if seq != latest + 1 {
                return Err(invalid(
                    event.kind,
                    format!(
                        "Sequence mismatch for aggregate {}: expected {}, got {seq}",
                        event.aggregate_id,
                        latest + 1
                    ),
                ));
            }
        }
        let duplicate: Option<(String, i64)> = db
            .query_row(
                "SELECT aggregate_id, seq FROM event WHERE id = ?",
                [&event.id],
                |row| Ok((row.get(0)?, row.get(1)?)),
            )
            .optional()?;
        if let Some((aggregate_id, seq)) = duplicate {
            return Err(invalid(
                event.kind,
                format!(
                    "Event {} already exists at aggregate {aggregate_id} sequence {seq}",
                    event.id
                ),
            ));
        }
        projector::project(&db, &event, now)?;
        if let Some(commit) = commit {
            commit(&db, event.seq)?;
        }
        db.execute(
            "INSERT INTO event_sequence (aggregate_id, seq, owner_id) VALUES (?1, ?2, ?3)
             ON CONFLICT (aggregate_id) DO UPDATE SET
               seq = ?2, owner_id = coalesce(owner_id, nullif(?3, ''))",
            params![event.aggregate_id, event.seq, claimed],
        )?;
        db.execute(
            "INSERT INTO event (id, aggregate_id, seq, type, data) VALUES (?, ?, ?, ?, ?)",
            params![
                event.id,
                event.aggregate_id,
                event.seq,
                format!("{}.{}", event.kind, event.version),
                sql::text(&event.data),
            ],
        )?;
        db.commit()?;
        Ok(Some(event))
    }
}

fn decode(
    definition: &'static Definition,
    id: String,
    data: Value,
    metadata: Option<Data>,
) -> Result<Event> {
    let kind = definition.kind;
    let data = definition
        .accept(data)
        .ok_or_else(|| invalid(kind, format!("Invalid data for {kind}")))?;
    let aggregate_id = data["sessionID"].as_str().unwrap_or_default().to_owned();
    Ok(Event {
        id,
        kind,
        version: definition.version,
        aggregate_id,
        seq: -1,
        data,
        metadata,
    })
}
