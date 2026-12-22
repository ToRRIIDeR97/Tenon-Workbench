use std::path::Path;
use std::time::{SystemTime, UNIX_EPOCH};

use serde_json::Value;
use sha2::{Digest, Sha256};

use super::vault_files::{self, Kind};
use crate::collate::compare_str;
use crate::json::{code_points, js_trim, write_string};
use crate::planner::store::{replace, StoreError};

const LOG_LIMIT: usize = 1_000;
const MAX_BYTES: u64 = 5 * 1024 * 1024;
const TITLE_LIMIT: usize = 200;
const ITEM_LIMIT: usize = 1_000;
const KINDS: &[&str] = &["task", "milestone"];
const STATUSES: &[&str] = &["todo", "doing", "done"];

#[derive(Debug, Clone, PartialEq)]
pub struct Item {
    pub id: String,
    pub title: String,
    pub kind: String,
    pub status: String,
    pub start: Option<String>,
    pub end: Option<String>,
}

pub fn progress(items: &[Item]) -> (usize, usize) {
    let tasks = items.iter().filter(|item| item.kind == "task");
    let done = tasks.clone().filter(|item| item.status == "done");
    (done.count(), tasks.count())
}

pub struct TimelineRead {
    pub revision: String,
    pub items: Vec<Item>,
    pub damaged: bool,
}

pub struct TimelineWritten {
    pub revision: String,
    pub damaged: bool,
    pub kept_aside: bool,
}

pub struct LogLine {
    pub machine: String,
    pub line: usize,
    pub at: String,
    pub author: String,
    pub text: String,
}

pub fn hash(text: &str) -> String {
    Sha256::digest(text.as_bytes())
        .iter()
        .map(|byte| format!("{byte:02x}"))
        .collect()
}

fn text_of(value: Option<&Value>, required: bool) -> Option<Option<String>> {
    match value {
        None if !required => Some(None),
        Some(Value::String(text)) => Some(Some(text.clone())),
        _ => None,
    }
}

fn literal(value: Option<&Value>, options: &[&str]) -> Option<String> {
    match value {
        Some(Value::String(text)) if options.contains(&text.as_str()) => Some(text.clone()),
        _ => None,
    }
}

fn item_of(value: &Value) -> Option<Item> {
    let record = value.as_object()?;
    Some(Item {
        id: text_of(record.get("id"), true)??,
        title: text_of(record.get("title"), true)??,
        kind: literal(record.get("kind"), KINDS)?,
        status: literal(record.get("status"), STATUSES)?,
        start: text_of(record.get("start"), false)?,
        end: text_of(record.get("end"), false)?,
    })
}

pub fn parse_items(source: &str) -> Option<Vec<Item>> {
    match serde_json::from_str::<Value>(source).ok()? {
        Value::Array(items) => items.iter().map(item_of).collect(),
        _ => None,
    }
}

fn decode_file(source: &str) -> Option<Vec<Item>> {
    let value = serde_json::from_str::<Value>(source).ok()?;
    let record = value.as_object()?;
    if record.get("version").and_then(Value::as_f64) != Some(1.0) {
        return None;
    }
    match record.get("items")? {
        Value::Array(items) => items.iter().map(item_of).collect(),
        _ => None,
    }
}

fn is_id(id: &str) -> bool {
    (1..=64).contains(&id.len())
        && id
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || byte == b'_' || byte == b'-')
}

fn digits(bytes: &[u8], count: usize) -> bool {
    bytes.len() >= count && bytes[..count].iter().all(u8::is_ascii_digit)
}

fn is_date(value: &str) -> bool {
    let bytes = value.as_bytes();
    if !(digits(bytes, 4)
        && bytes.get(4) == Some(&b'-')
        && digits(&bytes[5.min(bytes.len())..], 2)
        && bytes.get(7) == Some(&b'-')
        && digits(&bytes[8.min(bytes.len())..], 2))
    {
        return false;
    }
    let rest = &bytes[10..];
    if rest.is_empty() {
        return true;
    }
    if rest[0] != b'T' {
        return false;
    }
    let run = rest[1..]
        .iter()
        .take_while(|byte| byte.is_ascii_digit() || **byte == b':' || **byte == b'.')
        .count();
    if run == 0 {
        return false;
    }
    let zone = &rest[1 + run..];
    zone.is_empty()
        || zone == b"Z"
        || (zone.len() == 6
            && (zone[0] == b'+' || zone[0] == b'-')
            && digits(&zone[1..], 2)
            && zone[3] == b':'
            && digits(&zone[4..], 2))
}

pub fn clean(items: Vec<Item>) -> Option<Vec<Item>> {
    let cleaned: Vec<Item> = items
        .into_iter()
        .map(|item| Item {
            title: js_trim(&item.title).to_string(),
            start: item.start.filter(|value| !value.is_empty()),
            end: item.end.filter(|value| !value.is_empty()),
            ..item
        })
        .collect();
    let mut ids: Vec<&str> = cleaned.iter().map(|item| item.id.as_str()).collect();
    ids.sort_unstable();
    ids.dedup();
    let valid = cleaned.len() <= ITEM_LIMIT
        && ids.len() == cleaned.len()
        && cleaned.iter().all(|item| {
            is_id(&item.id)
                && !item.title.is_empty()
                && code_points(&item.title) <= TITLE_LIMIT
                && [&item.start, &item.end]
                    .iter()
                    .all(|value| value.as_deref().is_none_or(is_date))
        });
    valid.then_some(cleaned)
}

fn write_item(out: &mut Vec<u8>, item: &Item, indent: &str) {
    let fields = [
        ("id", Some(&item.id)),
        ("title", Some(&item.title)),
        ("kind", Some(&item.kind)),
        ("status", Some(&item.status)),
        ("start", item.start.as_ref()),
        ("end", item.end.as_ref()),
    ];
    out.extend_from_slice(indent.as_bytes());
    out.push(b'{');
    let mut first = true;
    for (name, value) in fields {
        let Some(value) = value else { continue };
        if !first {
            out.push(b',');
        }
        first = false;
        out.push(b'\n');
        out.extend_from_slice(indent.as_bytes());
        out.extend_from_slice(b"  ");
        write_string(out, name);
        out.extend_from_slice(b": ");
        write_string(out, value);
    }
    out.push(b'\n');
    out.extend_from_slice(indent.as_bytes());
    out.push(b'}');
}

pub fn encode(items: &[Item]) -> String {
    let mut out = b"{\n  \"version\": 1,\n  \"items\": [".to_vec();
    for (index, item) in items.iter().enumerate() {
        if index > 0 {
            out.push(b',');
        }
        out.push(b'\n');
        write_item(&mut out, item, "    ");
    }
    if !items.is_empty() {
        out.extend_from_slice(b"\n  ");
    }
    out.extend_from_slice(b"]\n}\n");
    String::from_utf8(out).unwrap_or_default()
}

fn write_compact_item(out: &mut Vec<u8>, item: &Item) {
    let fields = [
        ("id", Some(&item.id)),
        ("title", Some(&item.title)),
        ("kind", Some(&item.kind)),
        ("status", Some(&item.status)),
        ("start", item.start.as_ref()),
        ("end", item.end.as_ref()),
    ];
    out.push(b'{');
    for (index, (name, value)) in fields.into_iter().enumerate() {
        let Some(value) = value else { continue };
        if index > 0 {
            out.push(b',');
        }
        write_string(out, name);
        out.push(b':');
        write_string(out, value);
    }
    out.push(b'}');
}

pub fn items_compact(items: &[Item]) -> Vec<u8> {
    let mut out = vec![b'['];
    for (index, item) in items.iter().enumerate() {
        if index > 0 {
            out.push(b',');
        }
        write_compact_item(&mut out, item);
    }
    out.push(b']');
    out
}

pub fn timeline_json(
    revision: &str,
    damaged: bool,
    kept_aside: bool,
    items: Option<&[Item]>,
) -> Vec<u8> {
    let mut out = b"{\"revision\":".to_vec();
    write_string(&mut out, revision);
    out.extend_from_slice(if damaged {
        b",\"damaged\":true"
    } else {
        b",\"damaged\":false"
    });
    out.extend_from_slice(if kept_aside {
        b",\"keptAside\":true"
    } else {
        b",\"keptAside\":false"
    });
    if let Some(items) = items {
        out.extend_from_slice(b",\"items\":");
        out.extend_from_slice(&items_compact(items));
    }
    out.push(b'}');
    out
}

struct TimelineFile {
    target: String,
    bytes: Option<Vec<u8>>,
    read: TimelineRead,
}

fn timeline_file(base: &Path, folder: &str) -> Result<TimelineFile, StoreError> {
    let target = format!("{folder}/timeline.json");
    let path = vault_files::resolve(base, &target)?;
    let bytes = vault_files::read_small(&path, MAX_BYTES)?;
    let read = match &bytes {
        None => TimelineRead {
            revision: "new".into(),
            items: Vec::new(),
            damaged: false,
        },
        Some(bytes) => {
            let text = String::from_utf8_lossy(bytes);
            let decoded = decode_file(&text);
            TimelineRead {
                revision: hash(&text),
                damaged: decoded.is_none(),
                items: decoded.unwrap_or_default(),
            }
        }
    };
    Ok(TimelineFile {
        target,
        bytes,
        read,
    })
}

pub fn read_timeline(base: &Path, folder: &str) -> Result<TimelineRead, StoreError> {
    timeline_file(base, folder).map(|file| file.read)
}

fn now_ms() -> u128 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|elapsed| elapsed.as_millis())
        .unwrap_or_default()
}

pub fn write_timeline(
    base: &Path,
    folder: &str,
    items: &[Item],
    expected: Option<&str>,
) -> Result<TimelineWritten, StoreError> {
    let file = timeline_file(base, folder)?;
    if expected.is_some_and(|expected| expected != file.read.revision) {
        return Err(StoreError::Conflict("stale"));
    }
    let source = encode(items);
    let mut kept_aside = false;
    if let (true, Some(bytes)) = (file.read.damaged, &file.bytes) {
        let aside = vault_files::resolve(
            base,
            &format!("{folder}/timeline.json.corrupt-{}", now_ms()),
        )?;
        vault_files::create(&aside, bytes)?;
        kept_aside = true;
    }
    let target = vault_files::resolve(base, &file.target)?;
    let done = match &file.bytes {
        None => vault_files::create(&target, source.as_bytes())?,
        Some(bytes) => vault_files::write_if_unchanged(&target, source.as_bytes(), bytes)?,
    };
    if !done {
        return Err(StoreError::Conflict("stale"));
    }
    Ok(TimelineWritten {
        revision: hash(&source),
        damaged: file.read.damaged,
        kept_aside,
    })
}

fn is_line_break(c: char) -> bool {
    matches!(c, '\n' | '\r' | '\u{2028}' | '\u{2029}')
}

fn is_space(c: char) -> bool {
    crate::json::is_js_space(c) || is_line_break(c)
}

pub fn parse_line(line: &str) -> Option<(&str, &str, &str)> {
    let rest = line.strip_prefix("- ")?;
    let bytes = rest.as_bytes();
    let shape = digits(bytes, 4)
        && bytes.get(4) == Some(&b'-')
        && digits(&bytes[5.min(bytes.len())..], 2)
        && bytes.get(7) == Some(&b'-')
        && digits(&bytes[8.min(bytes.len())..], 2)
        && bytes.get(10) == Some(&b'T');
    if !shape {
        return None;
    }
    let tail = &rest[11..];
    let run = tail.find(is_space).unwrap_or(tail.len());
    if run == 0 {
        return None;
    }
    let at = &rest[..11 + run];
    let after = tail[run..].strip_prefix(" · ")?;
    if after.contains(is_line_break) {
        return None;
    }
    let (author, text) = after.split_once(" · ")?;
    Some((at, author, text))
}

pub fn parse_log(source: &str, machine: &str) -> Vec<LogLine> {
    let segments: Vec<&str> = source.split('\n').collect();
    let last = segments.len() - 1;
    segments
        .into_iter()
        .enumerate()
        .map(|(index, line)| {
            let line = if index < last {
                line.strip_suffix('\r').unwrap_or(line)
            } else {
                line
            };
            (index, line)
        })
        .filter_map(|(line, text)| {
            let (at, author, body) = parse_line(text)?;
            Some(LogLine {
                machine: machine.to_string(),
                line,
                at: at.to_string(),
                author: author.to_string(),
                text: body.to_string(),
            })
        })
        .collect()
}

pub struct Log {
    pub lines: Vec<LogLine>,
    pub skipped: Vec<(String, String)>,
}

pub fn read_log(base: &Path, folder: &str) -> Result<Log, StoreError> {
    let directory = vault_files::resolve(base, &format!("{folder}/log"))?;
    let mut lines = Vec::new();
    let mut skipped = Vec::new();
    for entry in vault_files::entries(&directory).unwrap_or_default() {
        let named = entry.name.len() >= 3
            && entry.name.is_char_boundary(entry.name.len() - 3)
            && entry.name[entry.name.len() - 3..].eq_ignore_ascii_case(".md");
        if !matches!(entry.kind, Kind::File) || !named {
            continue;
        }
        let read = vault_files::resolve(base, &format!("{folder}/log/{}", entry.name))
            .and_then(|path| vault_files::read_small(&path, MAX_BYTES));
        match read {
            Ok(None) => {}
            Ok(Some(bytes)) => lines.extend(parse_log(
                &String::from_utf8_lossy(&bytes),
                &entry.name[..entry.name.len() - 3],
            )),
            Err(error) => skipped.push((entry.name.clone(), error.code())),
        }
    }
    lines.sort_by(|left, right| {
        compare_str(&right.at, &left.at)
            .then_with(|| compare_str(&right.machine, &left.machine))
            .then(right.line.cmp(&left.line))
    });
    lines.truncate(LOG_LIMIT);
    Ok(Log { lines, skipped })
}

pub fn log_json(log: &Log) -> Vec<u8> {
    let mut out = b"{\"lines\":[".to_vec();
    for (index, line) in log.lines.iter().enumerate() {
        if index > 0 {
            out.push(b',');
        }
        out.push(b'[');
        write_string(&mut out, &line.machine);
        out.extend_from_slice(format!(",{},", line.line).as_bytes());
        write_string(&mut out, &line.at);
        out.push(b',');
        write_string(&mut out, &line.author);
        out.push(b',');
        write_string(&mut out, &line.text);
        out.push(b']');
    }
    out.extend_from_slice(b"],\"skipped\":[");
    for (index, (file, code)) in log.skipped.iter().enumerate() {
        if index > 0 {
            out.push(b',');
        }
        out.push(b'[');
        write_string(&mut out, file);
        out.push(b',');
        write_string(&mut out, code);
        out.push(b']');
    }
    out.extend_from_slice(b"]}");
    out
}

pub fn remove_log_line(base: &Path, relative: &str, line: &str) -> Result<bool, StoreError> {
    let path = vault_files::resolve(base, relative)?;
    vault_files::with_lock(&path, || {
        let Some(bytes) = vault_files::read_small(&path, MAX_BYTES)? else {
            return Ok(false);
        };
        let text = String::from_utf8_lossy(&bytes);
        let lines: Vec<&str> = text.split('\n').collect();
        let Some(index) = lines.iter().rposition(|candidate| *candidate == line) else {
            return Ok(false);
        };
        let kept: Vec<&str> = lines
            .iter()
            .enumerate()
            .filter(|(at, _)| *at != index)
            .map(|(_, line)| *line)
            .collect();
        replace(&path, kept.join("\n").as_bytes())?;
        Ok(true)
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn encodes_like_json_stringify() {
        assert_eq!(encode(&[]), "{\n  \"version\": 1,\n  \"items\": []\n}\n");
        let item = Item {
            id: "a".into(),
            title: "T \"q\"\u{1}".into(),
            kind: "task".into(),
            status: "done".into(),
            start: None,
            end: Some("2026-01-02".into()),
        };
        assert_eq!(
            encode(&[item]),
            "{\n  \"version\": 1,\n  \"items\": [\n    {\n      \"id\": \"a\",\n      \"title\": \"T \\\"q\\\"\\u0001\",\n      \"kind\": \"task\",\n      \"status\": \"done\",\n      \"end\": \"2026-01-02\"\n    }\n  ]\n}\n"
        );
    }

    #[test]
    fn validates_dates_and_ids() {
        assert!(is_date("2026-01-02"));
        assert!(is_date("2026-01-02T10:00:00.5+02:00"));
        assert!(is_date("2026-01-02T1Z"));
        assert!(!is_date("2026-01-02T"));
        assert!(!is_date("2026-01-02TZ"));
        assert!(!is_date("2026-1-02"));
        assert!(!is_date("2026-01-02T10+0200"));
        assert!(is_id("a_b-9"));
        assert!(!is_id("a b"));
    }

    #[test]
    fn parses_log_lines_like_the_regex() {
        assert_eq!(
            parse_line("- 2026-01-02T10:00Z · Ann · a · b"),
            Some(("2026-01-02T10:00Z", "Ann", "a · b"))
        );
        assert_eq!(
            parse_line("- 2026-01-02T10:00Z ·  ·  · "),
            Some(("2026-01-02T10:00Z", "", " · "))
        );
        assert_eq!(parse_line("- 2026-01-02T · a · b"), None);
        assert_eq!(parse_line("- 2026-01-02T1\u{a0}· a · b"), None);
        assert_eq!(parse_line("- 2026-01-02T1 · a\u{2028} · b"), None);
        assert_eq!(parse_line("- 2026-01-02T1 · a · b\r"), None);
        assert_eq!(parse_line("- 2026-01-02T1 · ab"), None);
        assert_eq!(parse_log("x\r\n- 2026-01-02T1 · a · b\r\n", "m")[0].line, 1);
        assert!(parse_log("- 2026-01-02T1 · a · b\r", "m").is_empty());
        let parsed = parse_log(
            "- 2026-11-02T10:00:00.000Z · agent · started · phase one\nnot an entry\r\n- 2026-11-02T11:00:00.000Z · you · done\n",
            "laptop-1a2b3c",
        );
        let entries: Vec<_> = parsed
            .iter()
            .map(|line| {
                (
                    line.at.as_str(),
                    line.author.as_str(),
                    line.text.as_str(),
                    line.machine.as_str(),
                )
            })
            .collect();
        assert_eq!(
            entries,
            [
                (
                    "2026-11-02T10:00:00.000Z",
                    "agent",
                    "started · phase one",
                    "laptop-1a2b3c"
                ),
                ("2026-11-02T11:00:00.000Z", "you", "done", "laptop-1a2b3c"),
            ]
        );
    }
}
