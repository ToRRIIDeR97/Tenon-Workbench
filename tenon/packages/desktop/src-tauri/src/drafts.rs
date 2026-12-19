use rusqlite::{params, Connection, OptionalExtension};
use serde_json::Value;
use sha2::{Digest, Sha256};
use std::collections::{HashMap, HashSet};
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};
use std::time::Duration;

pub const MAX_DRAFT_BLOB_BYTES: usize = 64 * 1024 * 1024;

pub struct DraftStore {
    connection: Mutex<Connection>,
    pending: Mutex<HashMap<String, Option<String>>>,
    scheduled: Mutex<bool>,
    on_flush_error: Box<dyn Fn(String) + Send + Sync>,
}

pub fn require_key(value: &Value) -> Result<String, String> {
    match value.as_str() {
        Some(key) if !key.is_empty() => Ok(key.to_string()),
        _ => Err("Invalid draft key".to_string()),
    }
}

pub fn require_value(value: &Value) -> Result<String, String> {
    value.as_str().map(str::to_string).ok_or_else(|| "Invalid draft value".to_string())
}

pub fn open(
    filename: &Path,
    on_flush_error: impl Fn(String) + Send + Sync + 'static,
    on_recovered: impl FnOnce(PathBuf),
) -> Result<Arc<DraftStore>, String> {
    match open_store(filename) {
        Ok(connection) => Ok(wrap(connection, on_flush_error)),
        Err(error) if is_corrupt(&error) => {
            let stamp = std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .map(|time| time.as_millis())
                .unwrap_or_default();
            let aside = PathBuf::from(format!("{}.damaged-{stamp}", filename.display()));
            for suffix in ["", "-wal", "-shm"] {
                let source = PathBuf::from(format!("{}{suffix}", filename.display()));
                if source.exists() {
                    let _ = std::fs::rename(&source, format!("{}{suffix}", aside.display()));
                }
            }
            on_recovered(aside);
            open_store(filename).map(|connection| wrap(connection, on_flush_error)).map_err(|error| error.to_string())
        }
        Err(error) => Err(error.to_string()),
    }
}

fn wrap(connection: Connection, on_flush_error: impl Fn(String) + Send + Sync + 'static) -> Arc<DraftStore> {
    Arc::new(DraftStore {
        connection: Mutex::new(connection),
        pending: Mutex::new(HashMap::new()),
        scheduled: Mutex::new(false),
        on_flush_error: Box::new(on_flush_error),
    })
}

fn is_corrupt(error: &rusqlite::Error) -> bool {
    let text = error.to_string().to_lowercase();
    ["malformed", "not a database", "sqlite_corrupt", "sqlite_notadb"].iter().any(|needle| text.contains(needle))
        || matches!(
            error.sqlite_error_code(),
            Some(rusqlite::ErrorCode::DatabaseCorrupt) | Some(rusqlite::ErrorCode::NotADatabase)
        )
}

fn open_store(filename: &Path) -> rusqlite::Result<Connection> {
    let connection = Connection::open(filename)?;
    connection.execute_batch(
        "PRAGMA journal_mode=WAL; PRAGMA synchronous=NORMAL; PRAGMA busy_timeout=5000; \
         CREATE TABLE IF NOT EXISTS document (key TEXT PRIMARY KEY, value TEXT NOT NULL); \
         CREATE TABLE IF NOT EXISTS blob (id TEXT PRIMARY KEY, data BLOB NOT NULL);",
    )?;
    for suffix in ["", "-wal", "-shm"] {
        crate::platform::owner_only(Path::new(&format!("{}{suffix}", filename.display())));
    }
    let mut used = HashSet::new();
    {
        let mut statement = connection.prepare("SELECT value FROM document")?;
        let values = statement.query_map([], |row| row.get::<_, String>(0))?;
        for value in values.flatten() {
            if let Ok(parsed) = serde_json::from_str::<Value>(&value) {
                collect_blob_ids(&parsed, &mut used);
            }
        }
    }
    let used_json = serde_json::to_string(&used.into_iter().collect::<Vec<_>>()).unwrap_or_else(|_| "[]".into());
    connection.execute("DELETE FROM blob WHERE id NOT IN (SELECT value FROM json_each(?1))", params![used_json])?;
    Ok(connection)
}

fn collect_blob_ids(value: &Value, used: &mut HashSet<String>) {
    match value {
        Value::Object(map) => {
            if let Some(id) = map.get("blob").and_then(|blob| blob.get("id")).and_then(Value::as_str) {
                used.insert(id.to_string());
            }
            map.values().for_each(|item| collect_blob_ids(item, used));
        }
        Value::Array(items) => items.iter().for_each(|item| collect_blob_ids(item, used)),
        _ => {}
    }
}

impl DraftStore {
    pub fn get(&self, key: &str) -> Option<String> {
        if let Some(value) = self.pending.lock().expect("draft lock").get(key) {
            return value.clone();
        }
        self.connection
            .lock()
            .expect("draft lock")
            .query_row("SELECT value FROM document WHERE key = ?1", params![key], |row| row.get(0))
            .optional()
            .ok()
            .flatten()
    }

    pub fn set(self: &Arc<Self>, key: String, value: Option<String>) {
        self.pending.lock().expect("draft lock").insert(key, value);
        let mut scheduled = self.scheduled.lock().expect("draft lock");
        if *scheduled {
            return;
        }
        *scheduled = true;
        let store = Arc::clone(self);
        tauri::async_runtime::spawn(async move {
            tokio::time::sleep(Duration::from_millis(500)).await;
            store.flush();
        });
    }

    pub fn flush(&self) {
        *self.scheduled.lock().expect("draft lock") = false;
        let writes: Vec<(String, Option<String>)> = self.pending.lock().expect("draft lock").drain().collect();
        if writes.is_empty() {
            return;
        }
        let result = (|| -> rusqlite::Result<()> {
            let mut connection = self.connection.lock().expect("draft lock");
            let transaction = connection.transaction()?;
            for (key, value) in &writes {
                match value {
                    None => transaction.execute("DELETE FROM document WHERE key = ?1", params![key])?,
                    Some(value) => transaction.execute(
                        "INSERT INTO document (key, value) VALUES (?1, ?2) ON CONFLICT(key) DO UPDATE SET value = excluded.value",
                        params![key, value],
                    )?,
                };
            }
            transaction.commit()
        })();
        if let Err(error) = result {
            let mut pending = self.pending.lock().expect("draft lock");
            for (key, value) in writes {
                pending.entry(key).or_insert(value);
            }
            (self.on_flush_error)(error.to_string());
        }
    }

    pub fn put_blob(&self, data: &[u8]) -> Result<String, String> {
        if data.len() > MAX_DRAFT_BLOB_BYTES {
            return Err("Draft blob too large".to_string());
        }
        let id = hex::encode(Sha256::digest(data));
        let connection = self.connection.lock().expect("draft lock");
        connection
            .execute("INSERT INTO blob (id, data) VALUES (?1, ?2) ON CONFLICT DO NOTHING", params![id, data])
            .map_err(|error| error.to_string())?;
        Ok(id)
    }

    pub fn get_blob(&self, id: &str) -> Option<Vec<u8>> {
        self.connection
            .lock()
            .expect("draft lock")
            .query_row("SELECT data FROM blob WHERE id = ?1", params![id], |row| row.get(0))
            .optional()
            .ok()
            .flatten()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn keeps_referenced_blobs_and_drops_orphans_on_open() {
        let dir = tempfile::tempdir().unwrap();
        let file = dir.path().join("drafts.sqlite");
        let store = open(&file, |_| {}, |_| {}).unwrap();
        let kept = store.put_blob(b"kept").unwrap();
        let orphan = store.put_blob(b"orphan").unwrap();
        store.pending.lock().unwrap().insert("a".into(), Some(format!("{{\"parts\":[{{\"blob\":{{\"id\":\"{kept}\"}}}}]}}")));
        store.flush();
        drop(store);
        let reopened = open(&file, |_| {}, |_| {}).unwrap();
        assert_eq!(reopened.get_blob(&kept).as_deref(), Some(&b"kept"[..]));
        assert!(reopened.get_blob(&orphan).is_none());
        assert!(reopened.get("a").unwrap().contains(&kept));
    }

    #[test]
    fn moves_a_damaged_store_aside() {
        let dir = tempfile::tempdir().unwrap();
        let file = dir.path().join("drafts.sqlite");
        std::fs::write(&file, b"this is not sqlite at all, just text padding to look like a header").unwrap();
        let mut recovered = None;
        let store = open(&file, |_| {}, |aside| recovered = Some(aside)).unwrap();
        assert!(recovered.is_some());
        assert!(store.get("missing").is_none());
    }

    #[test]
    fn pending_writes_are_visible_before_flush() {
        let dir = tempfile::tempdir().unwrap();
        let store = open(&dir.path().join("d.sqlite"), |_| {}, |_| {}).unwrap();
        store.pending.lock().unwrap().insert("k".into(), Some("v".into()));
        assert_eq!(store.get("k").as_deref(), Some("v"));
        store.pending.lock().unwrap().insert("k".into(), None);
        assert!(store.get("k").is_none());
    }
}
