use rusqlite::{params, OptionalExtension};
use serde_json::Value;

use super::projector::read_message;
use super::{sql, Result, Store};

#[derive(Clone, Debug, PartialEq)]
pub struct Entry {
    pub seq: i64,
    pub message: Value,
}

impl Store {
    pub(super) fn latest_compaction(&self, thread_id: &str) -> Result<Option<i64>> {
        Ok(self
            .db
            .query_row(
                "SELECT seq FROM session_message WHERE session_id = ? AND type = 'compaction'
                 ORDER BY seq DESC LIMIT 1",
                [thread_id],
                |row| row.get(0),
            )
            .optional()?)
    }

    pub fn context(&self, thread_id: &str) -> Result<Vec<Entry>> {
        let baseline = self
            .db
            .query_row(
                "SELECT baseline_seq FROM session_context_epoch WHERE session_id = ?",
                [thread_id],
                |row| row.get(0),
            )
            .optional()?;
        self.context_after(thread_id, baseline)
    }

    pub fn context_after(&self, thread_id: &str, baseline: Option<i64>) -> Result<Vec<Entry>> {
        let compaction = self.latest_compaction(thread_id)?;
        let mut query = self.db.prepare_cached(
            "SELECT id, type, data, seq FROM session_message
             WHERE session_id = ?1
               AND (?2 IS NULL OR seq >= ?2 OR (?3 IS NOT NULL AND type = 'system' AND seq > ?3))
               AND (?3 IS NULL OR type <> 'system' OR seq > ?3)
             ORDER BY seq",
        )?;
        let rows = query.query_map(params![thread_id, compaction, baseline], |row| {
            Ok((row.get(0)?, row.get(1)?, sql::json(row, 2)?, row.get(3)?))
        })?;
        rows.map(|row| {
            let (id, kind, data, seq) = row?;
            let message = read_message(id, kind, data)?;
            Ok(Entry { seq, message })
        })
        .collect()
    }
}
