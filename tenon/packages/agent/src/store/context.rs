use rusqlite::{params, Connection, OptionalExtension};
use serde_json::json;
use tenon_engine::context::{
    decode_snapshot, initialize, reconcile, replace, Generation, Reconciled, Snapshot, Source,
};

use super::{sql, Publish, Result, Store, StoreError};
use crate::ids;

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Prepared {
    pub baseline: String,
    pub baseline_seq: i64,
}

fn save(db: &Connection, thread_id: &str, generation: &Generation, seq: i64) -> Result<()> {
    db.execute(
        "INSERT INTO session_context_epoch (session_id, baseline, snapshot, baseline_seq)
         VALUES (?, ?, ?, ?)
         ON CONFLICT (session_id) DO UPDATE SET
           baseline = excluded.baseline, snapshot = excluded.snapshot, baseline_seq = excluded.baseline_seq",
        params![thread_id, generation.baseline, sql::text(&generation.snapshot), seq],
    )?;
    Ok(())
}

fn advance(db: &Connection, thread_id: &str, snapshot: &Snapshot) -> Result<()> {
    db.execute(
        "UPDATE session_context_epoch SET snapshot = ? WHERE session_id = ?",
        params![sql::text(snapshot), thread_id],
    )?;
    Ok(())
}

impl Store {
    pub fn prepare_context(
        &mut self,
        thread_id: &str,
        sources: &[Source],
        now: i64,
    ) -> Result<Prepared> {
        let stored = self
            .db
            .query_row(
                "SELECT baseline, snapshot, baseline_seq FROM session_context_epoch WHERE session_id = ?",
                [thread_id],
                |row| {
                    let prepared = Prepared {
                        baseline: row.get(0)?,
                        baseline_seq: row.get(2)?,
                    };
                    Ok((prepared, sql::json(row, 1)?))
                },
            )
            .optional()?;
        let Some((prepared, snapshot)) = stored else {
            let generation = initialize(sources).map_err(StoreError::ContextBlocked)?;
            let seq = self.latest_sequence(thread_id)?;
            return self.start_context(thread_id, &generation, seq);
        };
        let snapshot = decode_snapshot(snapshot).ok_or_else(|| StoreError::InvalidRow {
            table: "session_context_epoch",
            id: thread_id.to_owned(),
        })?;
        let compaction = self
            .latest_compaction(thread_id)?
            .filter(|seq| *seq > prepared.baseline_seq);
        let result = match compaction {
            Some(_) => replace(sources, &snapshot),
            None => reconcile(sources, &snapshot),
        };
        match result {
            Reconciled::Unchanged | Reconciled::Blocked => Ok(prepared),
            Reconciled::Replaced(generation) => {
                let seq = match compaction {
                    Some(seq) => seq,
                    None => self.latest_sequence(thread_id)?,
                };
                self.start_context(thread_id, &generation, seq)
            }
            Reconciled::Updated { text, snapshot } => {
                let data = json!({
                    "timestamp": now,
                    "sessionID": thread_id,
                    "messageID": ids::ascending("msg"),
                    "text": text,
                });
                let options = Publish {
                    commit: Some(&|db, _| advance(db, thread_id, &snapshot)),
                    ..Publish::default()
                };
                self.publish("session.next.context.updated", data, options, now)?;
                Ok(prepared)
            }
        }
    }

    fn start_context(
        &self,
        thread_id: &str,
        generation: &Generation,
        seq: i64,
    ) -> Result<Prepared> {
        save(&self.db, thread_id, generation, seq)?;
        Ok(Prepared {
            baseline: generation.baseline.clone(),
            baseline_seq: seq,
        })
    }

    pub fn reset_context(&self, thread_id: &str) -> Result<()> {
        self.db.execute(
            "DELETE FROM session_context_epoch WHERE session_id = ?",
            [thread_id],
        )?;
        Ok(())
    }
}
