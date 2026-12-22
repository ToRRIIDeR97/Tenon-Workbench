use base64::engine::general_purpose::{STANDARD_NO_PAD, URL_SAFE_NO_PAD};
use base64::Engine as _;
use rusqlite::types::{Value as Bound, ValueRef};
use rusqlite::{params, params_from_iter, Connection, OpenFlags, OptionalExtension, Row};
use serde_json::{json, Map, Value};
use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::{Mutex, PoisonError};
use std::time::Duration;
use tenon_engine::json::write_string;
use tenon_engine::sessions::{
    encode, raw_row, row, shaped, write_value, HARNESS_MODEL, MESSAGE, ORIGIN, PART, SESSION, SUMMARY,
};

const LIMIT_DIGITS: usize = 6;
const LAST_MOMENT: f64 = 8.64e15;
const LIST_LIMIT: usize = 100;
const SUMMARY_LIMIT: usize = 50;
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

#[derive(Default)]
pub struct Filter {
    pub directory: Option<String>,
    pub project: Option<String>,
    pub roots: bool,
    pub archived: bool,
    pub search: Option<String>,
    pub limit: Option<usize>,
}

pub struct Browse {
    pub order: Option<String>,
    pub search: Option<String>,
    pub directory: Option<String>,
    pub limit: Option<usize>,
    pub anchor: Option<Anchor>,
}

pub struct Anchor {
    id: String,
    time: i64,
    previous: bool,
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
    if value.is_empty() {
        return Some(String::new());
    }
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

fn posix(path: Value) -> Value {
    match path.as_str() {
        Some(path) if cfg!(windows) => json!(path.replace('\\', "/")),
        _ => path,
    }
}

fn tokens(row: &Row) -> Option<Value> {
    Some(json!({
        "input": column(row, "tokens_input")?,
        "output": column(row, "tokens_output")?,
        "reasoning": column(row, "tokens_reasoning")?,
        "cache": { "read": column(row, "tokens_cache_read")?, "write": column(row, "tokens_cache_write")? },
    }))
}

fn change_summary(row: &Row) -> Option<Value> {
    let counts = [column(row, "summary_additions")?, column(row, "summary_deletions")?, column(row, "summary_files")?];
    if counts.iter().all(Value::is_null) {
        return Some(Value::Null);
    }
    let mut summary = Map::new();
    for (name, count) in ["additions", "deletions", "files"].into_iter().zip(counts) {
        summary.insert(name.into(), if count.is_null() { json!(0) } else { count });
    }
    put(&mut summary, "diffs", parsed(row, "summary_diffs")?);
    Some(Value::Object(summary))
}

fn session_fields(row: &Row) -> Option<Map<String, Value>> {
    sound_revert(row)?;
    let mut info = Map::new();
    for (name, source) in [("id", "id"), ("slug", "slug"), ("projectID", "project_id"), ("workspaceID", "workspace_id")] {
        put(&mut info, name, column(row, source)?);
    }
    info.insert("directory".into(), json!(stored_directory(column(row, "directory")?.as_str()?)?));
    put(&mut info, "path", posix(column(row, "path")?));
    for (name, source) in [("parentID", "parent_id"), ("title", "title"), ("agent", "agent")] {
        put(&mut info, name, column(row, source)?);
    }
    let model = parsed(row, "model")?;
    if truthy(&model) {
        info.insert("model".into(), picked(&model, &["id", "providerID", "variant"]));
    }
    put(&mut info, "version", column(row, "version")?);
    put(&mut info, "summary", change_summary(row)?);
    put(&mut info, "cost", column(row, "cost")?);
    info.insert("tokens".into(), tokens(row)?);
    let share = column(row, "share_url")?;
    if truthy(&share) {
        info.insert("share".into(), json!({ "url": share }));
    }
    put(&mut info, "metadata", parsed(row, "metadata")?);
    let revert = parsed(row, "revert")?;
    if truthy(&revert) {
        let part = revert.get("partID").is_some_and(truthy);
        let names: &[&str] = if part { &["messageID", "partID", "snapshot", "diff"] } else { &["messageID", "snapshot", "diff"] };
        info.insert("revert".into(), picked(&revert, names));
    }
    let permission = parsed(row, "permission")?;
    if truthy(&permission) {
        info.insert("permission".into(), Value::Array(permission.as_array()?.clone()));
    }
    let mut time = Map::new();
    for (name, source) in [
        ("created", "time_created"),
        ("updated", "time_updated"),
        ("compacting", "time_compacting"),
        ("archived", "time_archived"),
    ] {
        put(&mut time, name, column(row, source)?);
    }
    info.insert("time".into(), Value::Object(time));
    Some(info)
}

fn session_info(row: &Row) -> Option<String> {
    let mut out = Vec::new();
    encode(&mut out, &Value::Object(session_fields(row)?), &SESSION)?;
    String::from_utf8(out).ok()
}

fn instance_name(value: &Value) -> Option<&str> {
    value.as_str().filter(|name| {
        let plain = |byte: u8| byte.is_ascii_alphanumeric() || byte == b'-' || byte == b'_';
        name.len() <= 64 && name.as_bytes().first().is_some_and(u8::is_ascii_alphabetic) && name.bytes().all(plain)
    })
}

fn session_summary(row: &Row, out: &mut Vec<u8>) -> Option<()> {
    let metadata = parsed(row, "metadata")?;
    let mut info = Map::new();
    put(&mut info, "id", column(row, "id")?);
    for (name, source) in [("parentID", "parent_id"), ("agent", "agent"), ("subpath", "path")] {
        let value = column(row, source)?;
        if truthy(&value) {
            info.insert(name.into(), if name == "subpath" { posix(value) } else { value });
        }
    }
    for (name, source) in [("projectID", "project_id"), ("title", "title"), ("cost", "cost")] {
        put(&mut info, name, column(row, source)?);
    }
    let instance = metadata.get("harnessInstanceID").and_then(instance_name).unwrap_or("opencode");
    info.insert("harnessInstanceID".into(), json!(instance));
    for (name, shape) in [("harnessModel", &HARNESS_MODEL), ("origin", &ORIGIN)] {
        if let Some(value) = metadata.get(name).and_then(|value| shaped(value, shape)) {
            info.insert(name.into(), value);
        }
    }
    let revision = metadata.get("harnessRevision").filter(|value| value.is_number()).cloned();
    info.insert("harnessRevision".into(), revision.unwrap_or(json!(0)));
    let model = parsed(row, "model")?;
    if truthy(&model) {
        let mut model = picked(&model, &["id", "providerID", "variant"]);
        if model.get("variant").is_none_or(Value::is_null) {
            model["variant"] = json!("default");
        }
        info.insert("model".into(), model);
    }
    info.insert("tokens".into(), tokens(row)?);
    let mut location = Map::new();
    location.insert("directory".into(), json!(stored_directory(column(row, "directory")?.as_str()?)?));
    let workspace = column(row, "workspace_id")?;
    if truthy(&workspace) {
        location.insert("workspaceID".into(), workspace);
    }
    info.insert("location".into(), Value::Object(location));
    let revert = parsed(row, "revert")?;
    if truthy(&revert) {
        info.insert("revert".into(), revert);
    }
    let mut time = Map::new();
    put(&mut time, "created", column(row, "time_created")?);
    put(&mut time, "updated", column(row, "time_updated")?);
    let archived = column(row, "time_archived")?;
    if truthy(&archived) {
        time.insert("archived".into(), archived);
    }
    if let Some(pinned) = metadata.get("pinned").filter(|value| value.is_number()) {
        time.insert("pinned".into(), pinned.clone());
    }
    if time.values().any(|value| value.as_f64().is_none_or(|value| value > LAST_MOMENT)) {
        return None;
    }
    info.insert("time".into(), Value::Object(time));
    encode(out, &Value::Object(info), &SUMMARY)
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

fn column_directory(directory: &str) -> Option<String> {
    let stored = if cfg!(windows) { directory.replace('\\', "/") } else { directory.to_string() };
    (!stored.is_empty() && stored_directory(&stored).is_some()).then_some(stored)
}

fn select(connection: &Connection, conditions: &[&str], bound: Vec<Bound>, order: &str, mut each: impl FnMut(&Row) -> Option<()>) -> Option<()> {
    let filter = if conditions.is_empty() { String::new() } else { format!(" WHERE {}", conditions.join(" AND ")) };
    let source = format!("SELECT {COLUMNS} FROM session{filter} ORDER BY {order} LIMIT ?");
    let mut statement = connection.prepare_cached(&source).ok()?;
    let mut rows = statement.query(params_from_iter(bound)).ok()?;
    while let Some(row) = rows.next().ok()? {
        each(row)?;
    }
    Some(())
}

fn narrowed(filter: &Filter) -> Option<(Vec<&'static str>, Vec<Bound>)> {
    let mut conditions = Vec::new();
    let mut bound = Vec::new();
    if let Some(project) = &filter.project {
        conditions.push("project_id = ?");
        bound.push(Bound::Text(project.clone()));
    }
    if let Some(directory) = &filter.directory {
        conditions.push("directory = ?");
        bound.push(Bound::Text(column_directory(directory)?));
    }
    if filter.roots {
        conditions.push("parent_id IS NULL");
    }
    if let Some(search) = filter.search.as_ref().filter(|search| !search.is_empty()) {
        conditions.push("title LIKE ?");
        bound.push(Bound::Text(format!("%{search}%")));
    }
    Some((conditions, bound))
}

fn project_threads(connection: &Connection, filter: &Filter) -> Option<Page> {
    let limit = filter.limit.unwrap_or(LIST_LIMIT);
    let (conditions, mut bound) = narrowed(filter)?;
    bound.push(Bound::Integer(limit as i64 + 1));
    let mut out = vec![b'['];
    let mut last = None;
    let mut count = 0;
    select(connection, &conditions, bound, "time_updated DESC", |row| {
        let updated: i64 = row.get("time_updated").ok()?;
        if last.replace(updated) == Some(updated) {
            return None;
        }
        count += 1;
        if count > limit {
            return Some(());
        }
        if count > 1 {
            out.push(b',');
        }
        encode(&mut out, &Value::Object(session_fields(row)?), &SESSION)
    })?;
    out.push(b']');
    Some(Page { body: String::from_utf8(out).ok()?, next: None })
}

fn project_label(connection: &Connection, id: &str) -> Option<Value> {
    let found: Option<(Option<String>, String)> = connection
        .prepare_cached("SELECT name, worktree FROM project WHERE id = ?1")
        .ok()?
        .query_row(params![id], |row| Ok((row.get(0)?, row.get(1)?)))
        .optional()
        .ok()?;
    let Some((name, worktree)) = found else {
        return Some(Value::Null);
    };
    let mut label = Map::new();
    label.insert("id".into(), json!(id));
    put(&mut label, "name", json!(name));
    label.insert("worktree".into(), json!(stored_directory(&worktree).filter(|worktree| !worktree.is_empty())?));
    Some(Value::Object(label))
}

fn all_threads(connection: &Connection, filter: &Filter) -> Option<Page> {
    let limit = filter.limit.unwrap_or(LIST_LIMIT);
    let (mut conditions, mut bound) = narrowed(filter)?;
    if !filter.archived {
        conditions.push("time_archived IS NULL");
    }
    bound.push(Bound::Integer(limit as i64 + 1));
    let mut out = vec![b'['];
    let mut last = (0i64, String::new());
    let mut labels: HashMap<String, Value> = HashMap::new();
    let mut count = 0;
    select(connection, &conditions, bound, "time_updated DESC, id DESC", |row| {
        count += 1;
        if count > limit {
            return sound_revert(row);
        }
        if count > 1 {
            out.push(b',');
        }
        last = (row.get("time_updated").ok()?, identifier(row.get_ref("id").ok()?.as_str().ok()?, "ses")?);
        let project: String = row.get("project_id").ok()?;
        let label = match labels.get(&project) {
            Some(label) => label.clone(),
            None => labels.entry(project.clone()).or_insert(project_label(connection, &project)?).clone(),
        };
        let mut info = session_fields(row)?;
        info.insert("project".into(), label);
        write_value(&mut out, &Value::Object(info))
    })?;
    out.push(b']');
    let next = (count > limit).then(|| URL_SAFE_NO_PAD.encode(format!(r#"{{"time":{},"id":"{}"}}"#, last.0, last.1)));
    Some(Page { body: String::from_utf8(out).ok()?, next })
}

impl Browse {
    pub fn resume(&mut self, cursor: &str) -> Option<()> {
        let bytes = URL_SAFE_NO_PAD.decode(cursor).ok()?;
        let parsed: Map<String, Value> = serde_json::from_slice(&bytes).ok()?;
        let anchor = parsed.get("anchor")?.as_object()?;
        if parsed.keys().any(|key| !["order", "search", "directory", "anchor"].contains(&key.as_str())) || anchor.len() != 3 {
            return None;
        }
        let text = |name: &str| match parsed.get(name) {
            Some(value) => value.as_str().map(|value| Some(value.to_string())),
            None => Some(None),
        };
        self.order = text("order")?;
        self.search = text("search")?;
        self.directory = text("directory")?;
        self.anchor = Some(Anchor {
            id: identifier(anchor.get("id")?.as_str()?, "ses")?,
            time: anchor.get("time")?.as_i64()?,
            previous: match anchor.get("direction")?.as_str()? {
                "previous" => true,
                "next" => false,
                _ => return None,
            },
        });
        Some(())
    }

    fn cursor(&self, (id, time): &(String, i64), direction: &str) -> String {
        let mut value = Map::new();
        put(&mut value, "order", json!(self.order));
        put(&mut value, "search", json!(self.search));
        put(&mut value, "directory", json!(self.directory));
        value.insert("anchor".into(), json!({ "id": id, "time": time, "direction": direction }));
        URL_SAFE_NO_PAD.encode(Value::Object(value).to_string())
    }
}

fn browsed(connection: &Connection, browse: &Browse) -> Option<Page> {
    let ascending = match browse.order.as_deref() {
        None | Some("desc") => false,
        Some("asc") => true,
        Some(_) => return None,
    };
    let previous = browse.anchor.as_ref().is_some_and(|anchor| anchor.previous);
    let ascending = ascending != previous;
    let filter = Filter { directory: browse.directory.clone(), search: browse.search.clone(), ..Filter::default() };
    let (mut conditions, mut bound) = narrowed(&filter)?;
    if let Some(anchor) = &browse.anchor {
        conditions.push(if ascending {
            "(time_created > ? OR (time_created = ? AND id > ?))"
        } else {
            "(time_created < ? OR (time_created = ? AND id < ?))"
        });
        bound.extend([Bound::Integer(anchor.time), Bound::Integer(anchor.time), Bound::Text(anchor.id.clone())]);
    }
    bound.push(Bound::Integer(browse.limit.unwrap_or(SUMMARY_LIMIT) as i64));
    let order = if ascending { "time_created ASC, id ASC" } else { "time_created DESC, id DESC" };
    let mut found: Vec<(Vec<u8>, (String, i64))> = Vec::new();
    select(connection, &conditions, bound, order, |row| {
        let mut out = Vec::new();
        session_summary(row, &mut out)?;
        let id = identifier(row.get_ref("id").ok()?.as_str().ok()?, "ses")?;
        found.push((out, (id, row.get("time_created").ok()?)));
        Some(())
    })?;
    if previous {
        found.reverse();
    }
    let mut out = b"{\"data\":[".to_vec();
    for (index, (item, _)) in found.iter().enumerate() {
        if index > 0 {
            out.push(b',');
        }
        out.extend_from_slice(item);
    }
    let cursor = match (found.first(), found.last()) {
        (Some((_, first)), Some((_, last))) => {
            json!({ "previous": browse.cursor(first, "previous"), "next": browse.cursor(last, "next") })
        }
        _ => json!({ "previous": null, "next": null }),
    };
    out.extend_from_slice(format!("],\"cursor\":{cursor}}}").as_bytes());
    Some(Page { body: String::from_utf8(out).ok()?, next: None })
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
        self.within(|connection| answer(connection, route, limit, before))
    }

    pub fn project_threads(&self, filter: &Filter) -> Option<Page> {
        self.within(|connection| project_threads(connection, filter))
    }

    pub fn all_threads(&self, filter: &Filter) -> Option<Page> {
        self.within(|connection| all_threads(connection, filter))
    }

    pub fn browse(&self, browse: &Browse) -> Option<Page> {
        self.within(|connection| browsed(connection, browse))
    }

    fn within(&self, read: impl FnOnce(&Connection) -> Option<Page>) -> Option<Page> {
        let mut held = self.connection.lock().unwrap_or_else(PoisonError::into_inner);
        let mut connection = match held.take() {
            Some(connection) => connection,
            None => {
                let flags = OpenFlags::SQLITE_OPEN_READ_ONLY | OpenFlags::SQLITE_OPEN_NO_MUTEX;
                let connection = Connection::open_with_flags(&self.file, flags).ok()?;
                connection.busy_timeout(Duration::from_millis(250)).ok()?;
                connection.execute_batch("PRAGMA cache_size = -16000").ok()?;
                connection
            }
        };
        let page = {
            let snapshot = connection.transaction().ok()?;
            read(&snapshot)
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
                 CREATE TABLE project (id, name, worktree);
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
        let first = store.browse(&Browse { order: None, search: None, directory: None, limit: Some(1), anchor: None }).unwrap();
        let first: Value = serde_json::from_str(&first.body).unwrap();
        assert_eq!(first["data"][0]["id"], "ses_2");
        let mut next = Browse { order: None, search: None, directory: None, limit: Some(1), anchor: None };
        next.resume(first["cursor"]["next"].as_str().unwrap()).unwrap();
        assert!(store.browse(&next).unwrap().body.contains(r#""id":"ses_1""#));
        let all = store.all_threads(&Filter { limit: Some(1), ..Filter::default() }).unwrap();
        assert!(all.next.is_some() && all.body.contains(r#""project":null"#));
        let project = Filter { project: Some("p".into()), ..Filter::default() };
        assert!(store.project_threads(&project).is_none());
        writer.execute("UPDATE session SET time_updated = 2 WHERE id = 'ses_1'", []).unwrap();
        assert!(store.project_threads(&project).unwrap().body.starts_with(r#"[{"id":"ses_1""#));
        writer.execute("UPDATE part SET data = '{\"type\":\"text\"}'", []).unwrap();
        assert!(read("/session/ses_1/message/msg_1", None, None).is_none());
    }
}
