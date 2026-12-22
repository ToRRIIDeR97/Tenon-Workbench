use base64::engine::general_purpose::{STANDARD_NO_PAD, URL_SAFE_NO_PAD};
use base64::Engine as _;
use rusqlite::types::ValueRef;
use rusqlite::{params, Connection, OpenFlags, OptionalExtension, Row};
use serde_json::{json, Map, Value};
use std::path::{Path, PathBuf};
use std::sync::{Mutex, PoisonError};
use std::time::Duration;
use tenon_engine::json::write_string;
use tenon_engine::sessions::{encode, raw_row, row, MESSAGE, PART, SESSION};

const LIMIT_DIGITS: usize = 6;
const COLUMNS: &str = "id, project_id, workspace_id, parent_id, slug, directory, path, title, version, share_url, \
    summary_additions, summary_deletions, summary_files, summary_diffs, metadata, cost, tokens_input, tokens_output, \
    tokens_reasoning, tokens_cache_read, tokens_cache_write, revert, permission, agent, model, time_created, \
    time_updated, time_compacting, time_archived";

pub enum Route {
    Session(String),
    Todo(String),
    Messages(String),
    Message(String, String),
}

pub struct Page {
    pub body: String,
    pub next: Option<String>,
}

pub struct Store {
    file: PathBuf,
    connection: Mutex<Option<Connection>>,
}

struct Cursor {
    id: String,
    time: i64,
}

fn identifier(value: &str, prefix: &str) -> Option<String> {
    let plain = value.bytes().all(|byte| byte.is_ascii_alphanumeric() || byte == b'_' || byte == b'-');
    (plain && value.starts_with(prefix)).then(|| value.to_string())
}

pub fn route(path: &str) -> Option<Route> {
    let mut parts = path.strip_prefix("/session/")?.split('/');
    let session = identifier(parts.next()?, "ses")?;
    let found = match (parts.next(), parts.next()) {
        (None, _) => Route::Session(session),
        (Some("todo"), None) => Route::Todo(session),
        (Some("message"), None) => Route::Messages(session),
        (Some("message"), Some(message)) => Route::Message(session, identifier(message, "msg")?),
        _ => return None,
    };
    parts.next().is_none().then_some(found)
}

pub fn page_limit(value: &str) -> Option<usize> {
    let plain = value.len() <= LIMIT_DIGITS && !value.starts_with('0') && value.bytes().all(|byte| byte.is_ascii_digit());
    plain.then(|| value.parse().ok())?
}

pub fn database(name: Option<&str>, data_home: Option<&str>, home: &Path) -> Option<PathBuf> {
    let name = name.filter(|name| !name.is_empty() && *name != ":memory:")?;
    if Path::new(name).is_absolute() {
        return Some(PathBuf::from(name));
    }
    let data = match data_home.filter(|value| !value.is_empty()) {
        Some(value) if Path::new(value).is_absolute() => PathBuf::from(value),
        Some(_) => return None,
        None => home.join(".local").join("share"),
    };
    Some(data.join("tenon-workbench").join(name))
}

impl Cursor {
    fn encode(&self) -> String {
        URL_SAFE_NO_PAD.encode(format!(r#"{{"id":"{}","time":{}}}"#, self.id, self.time))
    }

    fn decode(value: &str) -> Option<Self> {
        let bytes = URL_SAFE_NO_PAD.decode(value).or_else(|_| STANDARD_NO_PAD.decode(value)).ok()?;
        let parsed: Value = serde_json::from_slice(&bytes).ok()?;
        Some(Self {
            id: identifier(parsed.get("id")?.as_str()?, "msg")?,
            time: parsed.get("time")?.as_i64().filter(|time| *time >= 0)?,
        })
    }
}

fn stored_directory(value: &str) -> Option<String> {
    if !cfg!(windows) {
        return value.starts_with('/').then(|| value.to_string());
    }
    let value = value.replace('\\', "/");
    let drive = value.as_bytes().first().is_some_and(u8::is_ascii_alphabetic) && value.get(1..3) == Some(":/");
    if drive || value.starts_with("//") {
        return Some(value.replace('/', "\\"));
    }
    value.starts_with('/').then_some(value)
}

fn parsed(row: &Row, name: &str) -> Option<Value> {
    match row.get_ref(name).ok()? {
        ValueRef::Null => Some(Value::Null),
        ValueRef::Text(text) => serde_json::from_slice(text).ok(),
        _ => None,
    }
}

fn column(row: &Row, name: &str) -> Option<Value> {
    Some(match row.get_ref(name).ok()? {
        ValueRef::Null => Value::Null,
        ValueRef::Integer(value) => json!(value),
        ValueRef::Real(value) => json!(value),
        ValueRef::Text(text) => json!(std::str::from_utf8(text).ok()?),
        ValueRef::Blob(_) => return None,
    })
}

fn truthy(value: &Value) -> bool {
    !matches!(value, Value::Null | Value::Bool(false)) && value.as_str() != Some("") && value.as_f64() != Some(0.0)
}

fn put(map: &mut Map<String, Value>, name: &str, value: Value) {
    if !value.is_null() {
        map.insert(name.to_string(), value);
    }
}

fn picked(source: &Value, names: &[&str]) -> Value {
    let mut out = Map::new();
    for name in names {
        if let Some(value) = source.get(name) {
            out.insert(name.to_string(), value.clone());
        }
    }
    Value::Object(out)
}

fn sound_revert(row: &Row) -> Option<()> {
    let revert = parsed(row, "revert")?;
    let starts = |name: &str, prefix: &str| revert.get(name).and_then(Value::as_str).is_some_and(|id| id.starts_with(prefix));
    let part = revert.get("partID").is_none_or(|part| !truthy(part)) || starts("partID", "prt");
    (!truthy(&revert) || (starts("messageID", "msg") && part)).then_some(())
}

fn session_info(row: &Row) -> Option<String> {
    let text = |name| column(row, name);
    let mut info = Map::new();
    let columns = [
        ("id", "id"),
        ("slug", "slug"),
        ("projectID", "project_id"),
        ("workspaceID", "workspace_id"),
        ("parentID", "parent_id"),
        ("title", "title"),
        ("agent", "agent"),
        ("version", "version"),
        ("cost", "cost"),
    ];
    for (name, source) in columns {
        put(&mut info, name, text(source)?);
    }
    info.insert("directory".into(), json!(stored_directory(text("directory")?.as_str()?)?));
    let path = text("path")?;
    put(&mut info, "path", if cfg!(windows) { path.as_str().map_or(Value::Null, |path| json!(path.replace('\\', "/"))) } else { path });
    let changes = [text("summary_additions")?, text("summary_deletions")?, text("summary_files")?];
    if changes.iter().any(|value| !value.is_null()) {
        let [additions, deletions, files] = changes.map(|value| if value.is_null() { json!(0) } else { value });
        let mut summary = Map::new();
        put(&mut summary, "additions", additions);
        put(&mut summary, "deletions", deletions);
        put(&mut summary, "files", files);
        put(&mut summary, "diffs", parsed(row, "summary_diffs")?);
        info.insert("summary".into(), Value::Object(summary));
    }
    info.insert(
        "tokens".into(),
        json!({
            "input": text("tokens_input")?,
            "output": text("tokens_output")?,
            "reasoning": text("tokens_reasoning")?,
            "cache": { "read": text("tokens_cache_read")?, "write": text("tokens_cache_write")? },
        }),
    );
    let share = text("share_url")?;
    if truthy(&share) {
        info.insert("share".into(), json!({ "url": share }));
    }
    let model = parsed(row, "model")?;
    if truthy(&model) {
        info.insert("model".into(), picked(&model, &["id", "providerID", "variant"]));
    }
    put(&mut info, "metadata", parsed(row, "metadata")?);
    let permission = parsed(row, "permission")?;
    if truthy(&permission) {
        info.insert("permission".into(), permission);
    }
    let revert = parsed(row, "revert")?;
    if truthy(&revert) {
        let part = revert.get("partID").is_some_and(truthy);
        let names: &[&str] = if part { &["messageID", "partID", "snapshot", "diff"] } else { &["messageID", "snapshot", "diff"] };
        info.insert("revert".into(), picked(&revert, names));
    }
    let mut time = Map::new();
    for (name, source) in [
        ("created", "time_created"),
        ("updated", "time_updated"),
        ("compacting", "time_compacting"),
        ("archived", "time_archived"),
    ] {
        put(&mut time, name, text(source)?);
    }
    info.insert("time".into(), Value::Object(time));
    let mut out = Vec::new();
    encode(&mut out, &Value::Object(info), &SESSION)?;
    String::from_utf8(out).ok()
}

fn write_parts(connection: &Connection, out: &mut Vec<u8>, message: &str, raw: bool) -> Option<()> {
    let mut statement = connection
        .prepare_cached("SELECT id, session_id, data FROM part WHERE message_id = ?1 ORDER BY id")
        .ok()?;
    let mut rows = statement.query(params![message]).ok()?;
    out.push(b'[');
    let mut first = true;
    while let Some(found) = rows.next().ok()? {
        if !std::mem::take(&mut first) {
            out.push(b',');
        }
        let text = |index| found.get_ref(index).ok()?.as_str().ok();
        let ids = [("id", text(0)?), ("sessionID", text(1)?), ("messageID", message)];
        if raw {
            raw_row(out, text(2)?, &ids)?;
        } else {
            row(out, text(2)?, &ids, &PART)?;
        }
    }
    out.push(b']');
    Some(())
}

fn write_message(connection: &Connection, out: &mut Vec<u8>, session: &str, stored: &(String, i64, String), raw: bool) -> Option<()> {
    let (id, _, data) = stored;
    let ids = [("id", id.as_str()), ("sessionID", session)];
    out.extend_from_slice(b"{\"info\":");
    if raw {
        raw_row(out, data, &ids)?;
    } else {
        row(out, data, &ids, &MESSAGE)?;
    }
    out.extend_from_slice(b",\"parts\":");
    write_parts(connection, out, id, raw)?;
    out.push(b'}');
    Some(())
}

fn todos(connection: &Connection, session: &str) -> Option<String> {
    let mut statement = connection
        .prepare_cached("SELECT content, status, priority FROM todo WHERE session_id = ?1 ORDER BY position")
        .ok()?;
    let mut rows = statement.query(params![session]).ok()?;
    let mut out = vec![b'['];
    while let Some(row) = rows.next().ok()? {
        out.extend_from_slice(if out.len() > 1 { b",{" } else { b"{" });
        for (index, name) in ["content", "status", "priority"].into_iter().enumerate() {
            if index > 0 {
                out.push(b',');
            }
            write_string(&mut out, name);
            out.push(b':');
            write_string(&mut out, row.get_ref(index).ok()?.as_str().ok()?);
        }
        out.push(b'}');
    }
    out.push(b']');
    String::from_utf8(out).ok()
}

fn messages(connection: &Connection, session: &str, limit: Option<usize>, before: Option<Cursor>) -> Option<Page> {
    let wanted = limit.map_or(-1, |limit| limit as i64 + 1);
    let read = |row: &Row| Ok((row.get(0)?, row.get(1)?, row.get(2)?));
    let mut rows: Vec<(String, i64, String)> = match &before {
        Some(before) => connection
            .prepare_cached(
                "SELECT id, time_created, data FROM message WHERE session_id = ?1 \
                 AND (time_created < ?2 OR (time_created = ?2 AND id < ?3)) \
                 ORDER BY time_created DESC, id DESC LIMIT ?4",
            )
            .ok()?
            .query_map(params![session, before.time, before.id, wanted], read)
            .ok()?
            .collect::<Result<_, _>>()
            .ok()?,
        None => connection
            .prepare_cached(
                "SELECT id, time_created, data FROM message WHERE session_id = ?1 \
                 ORDER BY time_created DESC, id DESC LIMIT ?2",
            )
            .ok()?
            .query_map(params![session, wanted], read)
            .ok()?
            .collect::<Result<_, _>>()
            .ok()?,
    };
    let more = limit.is_some_and(|limit| rows.len() > limit);
    if let Some(limit) = limit {
        rows.truncate(limit);
    }
    let next = match rows.last().filter(|_| more) {
        Some((id, time, _)) => Some(Cursor { id: identifier(id, "msg")?, time: *time }.encode()),
        None => None,
    };
    let mut out = vec![b'['];
    for (index, stored) in rows.iter().rev().enumerate() {
        if index > 0 {
            out.push(b',');
        }
        write_message(connection, &mut out, session, stored, more)?;
    }
    out.push(b']');
    Some(Page { body: String::from_utf8(out).ok()?, next })
}

impl Store {
    pub fn new(file: PathBuf) -> Self {
        Self { file, connection: Mutex::new(None) }
    }

    pub fn read(&self, route: &Route, limit: Option<usize>, before: Option<&str>) -> Option<Page> {
        let before = match before {
            Some(value) => Some(Cursor::decode(value)?),
            None => None,
        };
        let mut held = self.connection.lock().unwrap_or_else(PoisonError::into_inner);
        let mut connection = match held.take() {
            Some(connection) => connection,
            None => {
                let flags = OpenFlags::SQLITE_OPEN_READ_ONLY | OpenFlags::SQLITE_OPEN_NO_MUTEX;
                let connection = Connection::open_with_flags(&self.file, flags).ok()?;
                connection.busy_timeout(Duration::from_millis(250)).ok()?;
                connection
            }
        };
        let page = {
            let snapshot = connection.transaction().ok()?;
            answer(&snapshot, route, limit, before)
        };
        *held = Some(connection);
        page
    }
}

fn answer(connection: &Connection, route: &Route, limit: Option<usize>, before: Option<Cursor>) -> Option<Page> {
    let (Route::Session(session) | Route::Todo(session) | Route::Messages(session) | Route::Message(session, _)) = route;
    let (directory, workspace, info) = connection
        .prepare_cached(&format!("SELECT {COLUMNS} FROM session WHERE id = ?1"))
        .ok()?
        .query_row(params![session], |row| {
            let info = match route {
                Route::Session(_) => session_info(row),
                Route::Message(..) => Some(String::new()),
                _ => sound_revert(row).map(|()| String::new()),
            };
            Ok((row.get::<_, String>("directory")?, row.get::<_, Option<String>>("workspace_id")?, info))
        })
        .optional()
        .ok()??;
    if workspace.is_some() || directory.contains('%') || !Path::new(&stored_directory(&directory)?).is_dir() {
        return None;
    }
    let info = info?;
    let body = match route {
        Route::Session(_) => info,
        Route::Todo(_) => todos(connection, session)?,
        Route::Messages(_) => return messages(connection, session, limit, before),
        Route::Message(_, message) => {
            let stored = connection
                .prepare_cached("SELECT id, time_created, data FROM message WHERE id = ?1 AND session_id = ?2")
                .ok()?
                .query_row(params![message, session], |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?)))
                .optional()
                .ok()??;
            let mut out = Vec::new();
            write_message(connection, &mut out, session, &stored, false)?;
            String::from_utf8(out).ok()?
        }
    };
    Some(Page { body, next: None })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn finds_routes_and_the_database() {
        assert!(matches!(route("/session/ses_1/message/msg_1"), Some(Route::Message(..))));
        assert!(matches!(route("/session/ses_1"), Some(Route::Session(_))));
        for path in ["/session/status", "/session/ses_1/", "/session/ses_1/diff", "/session/ses%20", "/session/ses_1/message/msg_1/x"] {
            assert!(route(path).is_none(), "{path}");
        }
        let home = std::env::temp_dir();
        assert_eq!(database(Some("a.db"), None, &home), Some(home.join(".local/share/tenon-workbench/a.db")));
        assert_eq!(database(Some(":memory:"), None, &home), None);
        assert_eq!(database(None, None, &home), None);
        assert_eq!(page_limit("20"), Some(20));
        assert_eq!(page_limit("0"), None);
        let cursor = Cursor { id: "msg_1".into(), time: 5 };
        assert_eq!(Cursor::decode(&cursor.encode()).map(|found| (found.id, found.time)), Some(("msg_1".into(), 5)));
    }

    #[test]
    fn pages_messages_from_the_database() {
        let folder = tempfile::tempdir().unwrap();
        let file = folder.path().join("a.db");
        let writer = Connection::open(&file).unwrap();
        writer
            .execute_batch(&format!(
                "PRAGMA journal_mode=WAL;
                 CREATE TABLE session ({COLUMNS});
                 CREATE TABLE message (id, session_id, time_created, data);
                 CREATE TABLE part (id, message_id, session_id, data);"
            ))
            .unwrap();
        let add = |id: &str, directory: &str| {
            writer
                .execute(
                    "INSERT INTO session (id, project_id, slug, directory, title, version, cost, tokens_input, tokens_output, \
                     tokens_reasoning, tokens_cache_read, tokens_cache_write, time_created, time_updated) \
                     VALUES (?1, 'p', 's', ?2, 't', '1', 0, 0, 0, 0, 0, 0, 1, 1)",
                    params![id, directory],
                )
                .unwrap();
        };
        add("ses_1", folder.path().to_str().unwrap());
        add("ses_2", folder.path().join("gone").to_str().unwrap());
        let data = r#"{"role":"user","time":{"created":1},"agent":"a","model":{"providerID":"p","modelID":"m"}}"#;
        for id in ["msg_1", "msg_2", "msg_3"] {
            writer.execute("INSERT INTO message VALUES (?1, 'ses_1', 1, ?2)", params![id, data]).unwrap();
        }
        writer.execute("INSERT INTO part VALUES ('prt_1', 'msg_1', 'ses_1', '{\"type\":\"text\",\"text\":\"hi\"}')", []).unwrap();
        let store = Store::new(file);
        let read = |path: &str, limit, before: Option<&str>| store.read(&route(path).unwrap(), limit, before);
        let first = read("/session/ses_1/message", Some(2), None).unwrap();
        assert!(first.body.contains("msg_2") && first.body.contains("msg_3") && !first.body.contains("msg_1"));
        let rest = read("/session/ses_1/message", Some(2), first.next.as_deref()).unwrap();
        assert!(rest.next.is_none() && rest.body.contains(r#""type":"text","text":"hi""#));
        writer.execute("UPDATE session SET title = 'new'", []).unwrap();
        assert!(read("/session/ses_1", None, None).unwrap().body.contains(r#""title":"new""#));
        assert!(read("/session/ses_2", None, None).is_none());
        assert!(read("/session/ses_3", None, None).is_none());
        writer.execute("UPDATE part SET data = '{\"type\":\"text\"}'", []).unwrap();
        assert!(read("/session/ses_1/message/msg_1", None, None).is_none());
    }
}
