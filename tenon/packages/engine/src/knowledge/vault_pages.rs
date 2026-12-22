use std::collections::HashSet;
use std::path::Path;
use std::time::{SystemTime, UNIX_EPOCH};

use serde_json::Value as Json;
use unicode_normalization::UnicodeNormalization;

use super::vault_files::{self, Kind};
use super::vault_index::{is_conflict_copy, is_page_path, markdown_files, title_from_body};
use super::vault_project::hash;
use super::wiki_links::{lowercase, page_keys, rewrite, space};
use crate::frontmatter::{self, WriteFailure};
use crate::json::write_string;
use crate::planner::store::StoreError;
use crate::time::{parse_ms, parses_as_date};
use crate::yaml::dump::{self, iso_string, Item, Shape};
use crate::yaml::value::{encode_units, Graph, Node, Piece, Text, Value};

const MAX_BYTES: u64 = 5 * 1024 * 1024;
const SMALL_FILE: u64 = 64 * 1024;
const TITLE_LIMIT: usize = 200;
const SEGMENT_LIMIT: usize = 120;
const HISTORY_LIMIT: usize = 20;
const RESERVED: [&str; 3] = ["id", "title", "updated_at"];
const BOM: u16 = 0xFEFF;
const SLASH: u16 = b'/' as u16;

pub(crate) fn units(text: &str) -> Vec<u16> {
    text.encode_utf16().collect()
}

pub(crate) fn text_of(units: &[u16]) -> String {
    String::from_utf16_lossy(units)
}

pub(crate) fn now_ms() -> f64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|elapsed| elapsed.as_millis() as f64)
        .unwrap_or_default()
}

pub fn fold(value: &str) -> Vec<u16> {
    lowercase(&units(&value.nfc().collect::<String>()))
}

pub(crate) fn trim(value: &[u16]) -> &[u16] {
    let start = value
        .iter()
        .position(|unit| !space(*unit))
        .unwrap_or(value.len());
    let end = value
        .iter()
        .rposition(|unit| !space(*unit))
        .map_or(start, |at| at + 1);
    &value[start..end.max(start)]
}

pub(crate) fn code_points(value: &[u16]) -> usize {
    char::decode_utf16(value.iter().copied()).count()
}

fn first_code_points(value: &[u16], limit: usize) -> Vec<u16> {
    let mut out = Vec::new();
    let mut taken = 0;
    let mut at = 0;
    while at < value.len() && taken < limit {
        let pair = (0xD800..0xDC00).contains(&value[at])
            && value
                .get(at + 1)
                .is_some_and(|next| (0xDC00..0xE000).contains(next));
        let width = if pair { 2 } else { 1 };
        out.extend_from_slice(&value[at..at + width]);
        at += width;
        taken += 1;
    }
    out
}

pub fn text_units(text: &Text) -> Vec<u16> {
    match text {
        Text::Plain(units) => units.clone(),
        Text::Mixed(pieces) => pieces
            .iter()
            .flat_map(|piece| match piece {
                Piece::Units(units) => units.clone(),
                Piece::Date(ms) => units(&iso_string(*ms).unwrap_or_else(|| "Invalid Date".into())),
            })
            .collect(),
    }
}

pub struct Projects {
    pairs: Vec<(String, String)>,
}

impl Projects {
    pub fn scan(base: &Path) -> Projects {
        let mut pairs: Vec<(String, String)> = Vec::new();
        for (folder, scanned) in
            vault_files::scan_folders(base, "project.json", SMALL_FILE).unwrap_or_default()
        {
            let vault_files::Scanned::Text(text) = scanned else {
                continue;
            };
            let Some(id) = project_id(&text) else {
                continue;
            };
            match pairs.iter_mut().find(|(known, _)| *known == id) {
                Some(pair) => pair.1 = folder,
                None => pairs.push((id, folder)),
            }
        }
        Projects { pairs }
    }

    pub fn folder(&self, id: &str) -> Option<&str> {
        self.pairs
            .iter()
            .find(|(known, _)| known == id)
            .map(|(_, folder)| folder.as_str())
    }

    fn folders(&self) -> impl Iterator<Item = &str> {
        self.pairs.iter().map(|(_, folder)| folder.as_str())
    }

    pub fn by_folder(&self) -> ByFolder {
        let mut index: Vec<(Vec<u16>, String)> = Vec::new();
        for (id, folder) in &self.pairs {
            let key = fold(folder);
            if !index.iter().any(|(known, _)| *known == key) {
                index.push((key, id.clone()));
            }
        }
        ByFolder(index)
    }
}

pub struct ByFolder(Vec<(Vec<u16>, String)>);

impl ByFolder {
    pub fn empty() -> ByFolder {
        ByFolder(Vec::new())
    }

    pub(crate) fn get(&self, folder: &str) -> Option<&str> {
        let key = fold(folder);
        self.0
            .iter()
            .find(|(known, _)| *known == key)
            .map(|(_, id)| id.as_str())
    }
}

pub fn is_project_id(id: &str) -> bool {
    id.len() > 8
        && id
            .get(..8)
            .is_some_and(|prefix| prefix.eq_ignore_ascii_case("project_"))
        && id[8..]
            .bytes()
            .all(|byte| byte.is_ascii_digit() || byte.is_ascii_alphabetic())
}

fn project_id(text: &str) -> Option<String> {
    let value: Json = serde_json::from_str(text).ok()?;
    let record = value.as_object()?;
    if record.get("version")?.as_f64() != Some(1.0) || !record.get("name")?.is_string() {
        return None;
    }
    let id = record.get("id")?.as_str()?;
    is_project_id(id).then(|| id.to_string())
}

pub struct FolderScan<T> {
    pub found: Vec<T>,
    pub unreadable: Vec<String>,
}

fn scan_decoded<T>(
    directory: &Path,
    name: &str,
    decode: impl Fn(&str, &str) -> Option<T>,
) -> FolderScan<T> {
    let Some(entries) = vault_files::scan_folders(directory, name, SMALL_FILE) else {
        return FolderScan {
            found: Vec::new(),
            unreadable: vec![directory
                .file_name()
                .map(|base| base.to_string_lossy().into_owned())
                .unwrap_or_default()],
        };
    };
    let mut scan = FolderScan {
        found: Vec::new(),
        unreadable: Vec::new(),
    };
    for (folder, scanned) in entries {
        match scanned {
            vault_files::Scanned::Missing => {}
            vault_files::Scanned::Unreadable => scan.unreadable.push(format!("{folder}/{name}")),
            vault_files::Scanned::Text(text) => match decode(&text, &folder) {
                Some(value) => scan.found.push(value),
                None => scan.unreadable.push(format!("{folder}/{name}")),
            },
        }
    }
    scan
}

pub fn project_folders(directory: &Path) -> FolderScan<(String, String)> {
    let scan = scan_decoded(directory, "project.json", |text, folder| {
        project_id(text).map(|id| (id, folder.to_string()))
    });
    let mut pairs: Vec<(String, String)> = Vec::new();
    for (id, folder) in scan.found {
        match pairs.iter_mut().find(|(known, _)| *known == id) {
            Some(pair) => pair.1 = folder,
            None => pairs.push((id, folder)),
        }
    }
    FolderScan {
        found: pairs,
        unreadable: scan.unreadable,
    }
}

pub struct WorkspaceFolder {
    pub folder: String,
    pub id: String,
    pub name: String,
    pub repository: Option<String>,
}

fn workspace_file(text: &str, folder: &str) -> Option<WorkspaceFolder> {
    let value: Json = serde_json::from_str(text).ok()?;
    let record = value.as_object()?;
    if record.get("version")?.as_f64() != Some(1.0) {
        return None;
    }
    let repository = match record.get("repository") {
        None => None,
        Some(value) => Some(value.as_str()?.to_string()),
    };
    Some(WorkspaceFolder {
        folder: folder.to_string(),
        id: record.get("id")?.as_str()?.to_string(),
        name: record.get("name")?.as_str()?.to_string(),
        repository,
    })
}

pub(crate) fn workspace_id(text: &str) -> Option<String> {
    workspace_file(text, "").map(|file| file.id)
}

pub fn workspace_folders(root: &Path) -> FolderScan<WorkspaceFolder> {
    scan_decoded(root, "workspace.json", workspace_file)
}

pub fn is_path(value: &str) -> bool {
    is_page_path(&units(value))
}

pub fn inside_folder(relative: &str, folder: &str) -> String {
    match relative.split_once('/') {
        Some((top, rest)) if fold(top) == fold(folder) => format!("{folder}/{rest}"),
        _ => format!("{folder}/{relative}"),
    }
}

fn ends_with_dot_or_space(value: &str) -> bool {
    value.ends_with('.') || value.ends_with(' ')
}

pub fn new_page_path(value: &str, projects: &Projects) -> Option<String> {
    let mut folders: Vec<&str> = value.split('/').collect();
    let name: String = folders.pop().unwrap_or_default().nfc().collect();
    let mut segments = folders.clone();
    segments.push(&name);
    let normal = segments.join("/");
    let stem = units(&name);
    let stem = text_of(&stem[..stem.len().saturating_sub(3)]);
    if !is_path(&normal) || ends_with_dot_or_space(&stem) {
        return None;
    }
    let first = fold(folders.first().copied().unwrap_or(""));
    match projects.folders().find(|folder| fold(folder) == first) {
        None => Some(normal),
        Some(folder) => Some(inside_folder(&normal, folder)),
    }
}

fn is_writable_folder(file: &str, by_folder: &ByFolder) -> bool {
    let segments: Vec<&str> = file.split('/').collect();
    !(segments.len() > 2
        && by_folder.get(segments[0]).is_some()
        && segments[1].to_lowercase() == "log")
}

fn is_listed(file: &[u16], by_folder: &ByFolder) -> bool {
    let name = file
        .rsplit(|unit| *unit == SLASH)
        .next()
        .unwrap_or_default();
    is_page_path(file) && is_writable_folder(&text_of(file), by_folder) && !is_conflict_copy(name)
}

fn project_of(relative: &str, by_folder: &ByFolder) -> Option<String> {
    let (top, _) = relative.split_once('/')?;
    by_folder.get(top).map(str::to_string)
}

fn basename(relative: &str) -> &str {
    relative.rsplit('/').next().unwrap_or(relative)
}

fn stem(relative: &str) -> &str {
    let name = basename(relative);
    match name.strip_suffix(".md") {
        Some(stem) if !stem.is_empty() => stem,
        _ => name,
    }
}

fn dirname(relative: &str) -> &str {
    relative
        .rsplit_once('/')
        .map_or(".", |(directory, _)| directory)
}

pub fn file_name_for(title: &str) -> Option<String> {
    let normal: String = title.nfc().collect();
    let replaced: String = normal
        .chars()
        .map(|c| {
            if "\\/:*?\"<>|#^[]".contains(c) {
                ' '
            } else {
                c
            }
        })
        .collect();
    let mut collapsed = String::new();
    let mut in_space = false;
    for c in replaced.chars() {
        if crate::json::is_js_space(c) || matches!(c, '\n' | '\r' | '\u{2028}' | '\u{2029}') {
            if !in_space {
                collapsed.push(' ');
            }
            in_space = true;
        } else {
            collapsed.push(c);
            in_space = false;
        }
    }
    let trimmed = text_of(trim(&units(&collapsed)));
    let name = trimmed.trim_end_matches(['.', ' ']);
    if name.is_empty() {
        return None;
    }
    let kept = first_code_points(&units(name), SEGMENT_LIMIT - 3);
    Some(format!("{}.md", text_of(&kept)))
}

pub enum Prop {
    Value(Value),
    Iso(String),
}

pub struct Info {
    pub id: String,
    pub path: String,
    pub title: Vec<u16>,
    pub project_id: Option<String>,
    pub properties: Vec<(Vec<u16>, Prop)>,
    pub updated_at: String,
}

pub struct Page {
    pub info: Info,
    pub body: Vec<u16>,
    pub revision: String,
    pub graph: Graph,
    pub entries: Vec<(Vec<u16>, Value)>,
    pub bom: bool,
    pub bytes: Vec<u8>,
}

fn data_entries(data: &Value, graph: &Graph) -> Vec<(Vec<u16>, Value)> {
    match data {
        Value::Node(_) => match graph.node(data) {
            Some(Node::Date(_)) => Vec::new(),
            _ => graph
                .entries(data)
                .into_iter()
                .map(|(key, value)| (text_units(&key), value))
                .collect(),
        },
        Value::String(text) => text_units(text)
            .into_iter()
            .enumerate()
            .map(|(at, unit)| {
                (
                    units(&at.to_string()),
                    Value::String(Text::Plain(vec![unit])),
                )
            })
            .collect(),
        _ => Vec::new(),
    }
}

fn reserved(key: &[u16]) -> bool {
    RESERVED.iter().any(|name| units(name) == key)
}

pub(crate) fn lookup<'a>(entries: &'a [(Vec<u16>, Value)], key: &str) -> Option<&'a Value> {
    let key = units(key);
    entries
        .iter()
        .rev()
        .find(|(name, _)| *name == key)
        .map(|(_, value)| value)
}

fn is_id(id: &[u16]) -> bool {
    (1..=64).contains(&id.len())
        && id.iter().all(|unit| {
            *unit < 0x80
                && ((*unit as u8).is_ascii_alphanumeric()
                    || *unit == b'_' as u16
                    || *unit == b'-' as u16)
        })
}

pub fn describe(
    relative: &str,
    entries: &[(Vec<u16>, Value)],
    graph: &Graph,
    body: &[u16],
    project_id: Option<String>,
) -> Result<Info, StoreError> {
    let invalid = || StoreError::Invalid("invalid_page");
    let title = match lookup(entries, "title") {
        Some(Value::String(text)) => trim(&text_units(text)).to_vec(),
        _ => Vec::new(),
    };
    let id = match lookup(entries, "id") {
        Some(Value::String(text)) if is_id(&text_units(text)) => text_of(&text_units(text)),
        _ => format!("page_{}", &hash(relative)[..26]),
    };
    let title = if !title.is_empty() {
        title
    } else {
        let from_body = title_from_body(body);
        if !from_body.is_empty() {
            from_body
        } else {
            units(stem(relative))
        }
    };
    let mut properties = Vec::new();
    for (key, value) in entries {
        if reserved(key) {
            continue;
        }
        let prop = match graph.node(value) {
            Some(Node::Date(ms)) => Prop::Iso(iso_string(*ms).ok_or_else(invalid)?),
            _ => Prop::Value(value.clone()),
        };
        properties.push((key.clone(), prop));
    }
    let updated_at = match lookup(entries, "updated_at") {
        Some(Value::String(text)) => {
            let text = text_of(&text_units(text));
            if parses_as_date(&text) {
                text
            } else {
                String::new()
            }
        }
        Some(value) => match graph.node(value) {
            Some(Node::Date(ms)) => iso_string(*ms).unwrap_or_default(),
            _ => String::new(),
        },
        None => String::new(),
    };
    Ok(Info {
        id,
        path: relative.to_string(),
        title: first_code_points(&title, TITLE_LIMIT),
        project_id,
        properties,
        updated_at,
    })
}

pub fn entries_of(data: &Value, graph: &Graph) -> Vec<(Vec<u16>, Value)> {
    data_entries(data, graph)
}

pub fn decode(
    relative: &str,
    raw: &str,
    by_folder: &ByFolder,
    bytes: Vec<u8>,
) -> Result<Page, StoreError> {
    let all = units(raw);
    let bom = all.first() == Some(&BOM);
    let source = if bom { &all[1..] } else { &all[..] };
    let loaded = frontmatter::load(source).map_err(|_| StoreError::Invalid("invalid_page"))?;
    let body = source[loaded.content..].to_vec();
    let entries = data_entries(&loaded.data, &loaded.graph);
    let graph = loaded.graph;
    let info = describe(
        relative,
        &entries,
        &graph,
        &body,
        project_of(relative, by_folder),
    )?;
    Ok(Page {
        info,
        body,
        revision: hash(raw),
        graph,
        entries,
        bom,
        bytes,
    })
}

fn write_json_value(
    out: &mut String,
    graph: &Graph,
    value: &Value,
    stack: &mut Vec<usize>,
) -> Result<(), StoreError> {
    match value {
        Value::Undefined | Value::Null => out.push_str("null"),
        Value::Bool(flag) => out.push_str(if *flag { "true" } else { "false" }),
        Value::Number(number) => out.push_str(&crate::json::js_number(*number)),
        Value::String(text) => encode_units(out, &text_units(text)),
        Value::Node(id) => {
            if stack.contains(id) {
                return Err(StoreError::Invalid("invalid_page"));
            }
            stack.push(*id);
            match &graph.nodes[*id] {
                Node::Date(ms) => match iso_string(*ms) {
                    Some(iso) => encode_units(out, &units(&iso)),
                    None => out.push_str("null"),
                },
                Node::Binary(bytes) => {
                    out.push_str("{\"type\":\"Buffer\",\"data\":[");
                    let list: Vec<String> = bytes.iter().map(u8::to_string).collect();
                    out.push_str(&list.join(","));
                    out.push_str("]}");
                }
                Node::Array(items) => {
                    out.push('[');
                    for (at, item) in items.iter().enumerate() {
                        if at > 0 {
                            out.push(',');
                        }
                        write_json_value(out, graph, item, stack)?;
                    }
                    out.push(']');
                }
                Node::Object(_) => {
                    out.push('{');
                    let mut first = true;
                    for (key, item) in graph.entries(value) {
                        if item == Value::Undefined {
                            continue;
                        }
                        if !first {
                            out.push(',');
                        }
                        first = false;
                        encode_units(out, &text_units(&key));
                        out.push(':');
                        write_json_value(out, graph, &item, stack)?;
                    }
                    out.push('}');
                }
            }
            stack.pop();
        }
    }
    Ok(())
}

pub fn write_info(
    out: &mut String,
    info: &Info,
    graph: &Graph,
    project: bool,
) -> Result<(), StoreError> {
    out.push_str("{\"id\":");
    encode_units(out, &units(&info.id));
    out.push_str(",\"path\":");
    encode_units(out, &units(&info.path));
    out.push_str(",\"title\":");
    encode_units(out, &info.title);
    if project {
        out.push_str(",\"projectId\":");
        match &info.project_id {
            Some(id) => encode_units(out, &units(id)),
            None => out.push_str("null"),
        }
    }
    out.push_str(",\"properties\":{");
    let mut first = true;
    for (key, prop) in &info.properties {
        if matches!(prop, Prop::Value(Value::Undefined)) {
            continue;
        }
        if !first {
            out.push(',');
        }
        first = false;
        encode_units(out, key);
        out.push(':');
        match prop {
            Prop::Iso(iso) => encode_units(out, &units(iso)),
            Prop::Value(value) => write_json_value(out, graph, value, &mut Vec::new())?,
        }
    }
    out.push_str("},\"updatedAt\":");
    encode_units(out, &units(&info.updated_at));
    out.push('}');
    Ok(())
}

pub fn page_json(page: &Page) -> Result<String, StoreError> {
    let mut out = String::with_capacity(page.body.len() + 256);
    out.push_str("{\"info\":");
    write_info(&mut out, &page.info, &page.graph, true)?;
    out.push_str(",\"body\":");
    encode_units(&mut out, &page.body);
    out.push_str(",\"revision\":");
    encode_units(&mut out, &units(&page.revision));
    out.push('}');
    Ok(out)
}

pub(crate) fn item_of(value: &Value, offset: usize) -> Item {
    match value {
        Value::Undefined => Item::Undefined,
        Value::Null => Item::Null,
        Value::Bool(flag) => Item::Bool(*flag),
        Value::Number(number) => Item::Number(*number),
        Value::String(text) => Item::String(text_units(text)),
        Value::Node(id) => Item::Node(id + offset),
    }
}

pub(crate) fn shapes_of(graph: &Graph) -> Vec<Shape> {
    graph
        .nodes
        .iter()
        .enumerate()
        .map(|(id, node)| match node {
            Node::Array(items) => Shape::Array(items.iter().map(|item| item_of(item, 0)).collect()),
            Node::Object(_) => Shape::Object(
                graph
                    .entries(&Value::Node(id))
                    .into_iter()
                    .map(|(key, value)| (text_units(&key), item_of(&value, 0)))
                    .collect(),
            ),
            Node::Date(ms) => Shape::Date(*ms),
            Node::Binary(bytes) => Shape::Binary(bytes.clone()),
        })
        .collect()
}

pub struct Input {
    shapes: Vec<Shape>,
    entries: Vec<(Vec<u16>, Item)>,
}

pub enum Source<'a> {
    Data(&'a Page),
    Input(&'a Input),
    Empty,
}

pub(crate) fn array_index(key: &[u16]) -> Option<u32> {
    if key.is_empty() || key.len() > 10 || (key.len() > 1 && key[0] == b'0' as u16) {
        return None;
    }
    if !key
        .iter()
        .all(|unit| (b'0' as u16..=b'9' as u16).contains(unit))
    {
        return None;
    }
    let value: u64 = text_of(key).parse().ok()?;
    (value < u32::MAX as u64).then_some(value as u32)
}

pub fn encode(
    id: &str,
    title: &[u16],
    updated_at: &str,
    source: Source,
    body: &[u16],
    bom: bool,
) -> Result<String, StoreError> {
    let (mut shapes, rest): (Vec<Shape>, Vec<(Vec<u16>, Item)>) = match source {
        Source::Data(page) => (
            shapes_of(&page.graph),
            page.entries
                .iter()
                .map(|(key, value)| (key.clone(), item_of(value, 0)))
                .collect(),
        ),
        Source::Input(input) => (input.shapes.clone(), input.entries.clone()),
        Source::Empty => (Vec::new(), Vec::new()),
    };
    let rest: Vec<(Vec<u16>, Item)> = rest
        .into_iter()
        .filter(|(key, _)| !reserved(key) && *key != units("__proto__"))
        .collect();
    let mut indexed: Vec<(u32, Vec<u16>, Item)> = Vec::new();
    let mut named: Vec<(Vec<u16>, Item)> = vec![
        (units("id"), Item::String(units(id))),
        (units("title"), Item::String(title.to_vec())),
    ];
    for (key, item) in rest {
        match array_index(&key) {
            Some(index) => match indexed.iter_mut().find(|(known, _, _)| *known == index) {
                Some(slot) => slot.2 = item,
                None => indexed.push((index, key, item)),
            },
            None => match named.iter_mut().find(|(known, _)| *known == key) {
                Some(slot) => slot.1 = item,
                None => named.push((key, item)),
            },
        }
    }
    named.push((units("updated_at"), Item::String(units(updated_at))));
    indexed.sort_by_key(|(index, _, _)| *index);
    let mut root: Vec<(Vec<u16>, Item)> = indexed
        .into_iter()
        .map(|(_, key, item)| (key, item))
        .collect();
    root.extend(named);
    shapes.push(Shape::Object(root));
    let top = Item::Node(shapes.len() - 1);
    let written = frontmatter::write(&shapes, &top).map_err(|error| match error {
        WriteFailure::Depth => StoreError::Invalid("too_large"),
        _ => StoreError::Invalid("invalid_page"),
    })?;
    let mut out: Vec<u16> = Vec::with_capacity(written.len() + body.len() + 2);
    if bom {
        out.push(BOM);
    }
    out.extend(written);
    out.extend_from_slice(body);
    if body.last() != Some(&(b'\n' as u16)) {
        out.push(b'\n' as u16);
    }
    Ok(text_of(&out))
}

fn scalar(item: &Item) -> bool {
    match item {
        Item::Null | Item::String(_) | Item::Bool(_) => true,
        Item::Number(number) => number.is_finite(),
        _ => false,
    }
}

fn json_length(item: &Item, shapes: &[Shape]) -> usize {
    match item {
        Item::Null => 4,
        Item::Bool(flag) => {
            if *flag {
                4
            } else {
                5
            }
        }
        Item::Number(number) => crate::json::js_number(*number).len(),
        Item::String(units) => {
            let mut out = String::new();
            encode_units(&mut out, units);
            out.encode_utf16().count()
        }
        Item::Node(id) => match &shapes[*id] {
            Shape::Array(items) => {
                1 + items
                    .iter()
                    .map(|item| json_length(item, shapes) + 1)
                    .sum::<usize>()
                    .max(1)
            }
            _ => 0,
        },
        _ => 0,
    }
}

pub fn input(encoded: &str) -> Option<Option<Input>> {
    let (shapes, root) = dump::decode(&units(encoded))?;
    let Item::Node(id) = root else {
        return Some(None);
    };
    let Some(Shape::Object(entries)) = shapes.get(id).cloned() else {
        return Some(None);
    };
    let key_ok = |key: &[u16]| {
        key.len() <= 64
            && key.first().is_some_and(|unit| {
                *unit < 0x80 && ((*unit as u8).is_ascii_alphabetic() || *unit == b'_' as u16)
            })
            && key.iter().all(|unit| {
                *unit < 0x80
                    && ((*unit as u8).is_ascii_alphanumeric()
                        || *unit == b'_' as u16
                        || *unit == b'-' as u16)
            })
    };
    let valid = entries.iter().all(|(key, item)| {
        key_ok(key)
            && !reserved(key)
            && (scalar(item)
                || matches!(item, Item::Node(node) if matches!(&shapes[*node], Shape::Array(items) if items.len() <= 100 && items.iter().all(scalar))))
    });
    if !valid || entries.len() > 64 {
        return Some(None);
    }
    let length = 1 + entries
        .iter()
        .map(|(key, item)| {
            json_length(&Item::String(key.clone()), &shapes) + 1 + json_length(item, &shapes) + 1
        })
        .sum::<usize>()
        .max(1);
    if length > 16 * 1024 {
        return Some(None);
    }
    Some(Some(Input { shapes, entries }))
}

fn history_folder(relative: &str) -> String {
    format!(".history/{}", &relative[..relative.len() - 3])
}

fn is_revision(name: &str) -> bool {
    let bytes = name.as_bytes();
    bytes.len() == 30
        && bytes[..13].iter().all(u8::is_ascii_digit)
        && bytes[13] == b'-'
        && bytes[14..]
            .iter()
            .all(|byte| byte.is_ascii_digit() || (b'a'..=b'f').contains(byte))
}

fn versions(base: &Path, relative: &str) -> Result<Vec<String>, StoreError> {
    let folder = vault_files::resolve(base, &history_folder(relative))?;
    let mut found: Vec<String> = vault_files::entries(&folder)
        .unwrap_or_default()
        .into_iter()
        .filter(|entry| matches!(entry.kind, Kind::File))
        .filter_map(|entry| {
            entry
                .name
                .strip_suffix(".md")
                .filter(|name| is_revision(name))
                .map(str::to_string)
        })
        .collect();
    found.sort();
    found.reverse();
    Ok(found)
}

fn read_file(base: &Path, relative: &str, limit: u64) -> Result<Option<Vec<u8>>, StoreError> {
    vault_files::read_small(&vault_files::resolve(base, relative)?, limit)
}

fn create(base: &Path, relative: &str, content: &[u8]) -> Result<(bool, String), StoreError> {
    let path = vault_files::resolve(base, relative)?;
    Ok((
        vault_files::create(&path, content)?,
        path.to_string_lossy().into_owned(),
    ))
}

fn write_if_unchanged(
    base: &Path,
    relative: &str,
    content: &[u8],
    expected: &[u8],
) -> Result<(bool, String), StoreError> {
    let path = vault_files::resolve(base, relative)?;
    Ok((
        vault_files::write_if_unchanged(&path, content, expected)?,
        path.to_string_lossy().into_owned(),
    ))
}

fn remove(base: &Path, relative: &str) -> Result<String, StoreError> {
    let path = vault_files::resolve(base, relative)?;
    vault_files::remove(&path)?;
    Ok(path.to_string_lossy().into_owned())
}

#[derive(Default)]
pub struct Effects {
    pub forget: Vec<String>,
    pub warnings: Vec<(&'static str, String, String)>,
}

pub fn read_page(base: &Path, relative: &str, by_folder: &ByFolder) -> Result<Page, StoreError> {
    let bytes = read_file(base, relative, MAX_BYTES)?.ok_or(StoreError::Missing)?;
    let raw = String::from_utf8_lossy(&bytes).into_owned();
    decode(relative, &raw, by_folder, bytes)
}

fn keep_version(
    base: &Path,
    relative: &str,
    current: &Page,
    effects: &mut Effects,
) -> Result<(), StoreError> {
    let time = parse_ms(&current.info.updated_at).unwrap_or_else(now_ms);
    let name = format!(
        "{:0>13}-{}",
        (time as i64).to_string(),
        &current.revision[..16]
    );
    create(
        base,
        &format!("{}/{name}.md", history_folder(relative)),
        &current.bytes,
    )?;
    let pruned = versions(base, relative).and_then(|all| {
        all.iter().skip(HISTORY_LIMIT).try_for_each(|version| {
            remove(base, &format!("{}/{version}.md", history_folder(relative))).map(|_| ())
        })
    });
    if let Err(error) = pruned {
        effects.warnings.push((
            "Could not prune page history",
            relative.to_string(),
            error.code(),
        ));
    }
    Ok(())
}

fn too_large(source: &str) -> Result<(), StoreError> {
    if source.len() as u64 > MAX_BYTES {
        return Err(StoreError::Invalid("too_large"));
    }
    Ok(())
}

pub struct Write<'a> {
    pub body: &'a str,
    pub title: Option<&'a str>,
    pub properties: Option<&'a str>,
    pub expected: Option<&'a str>,
    pub create: bool,
    pub folder: Option<&'a str>,
    pub id: &'a str,
}

pub fn write_page(
    base: &Path,
    relative: &str,
    write: Write,
    effects: &mut Effects,
) -> Result<Page, StoreError> {
    let inside = match write.folder {
        None => relative.to_string(),
        Some(folder) => inside_folder(relative, folder),
    };
    if !is_path(&inside) {
        return Err(StoreError::Invalid("invalid_path"));
    }
    let projects = Projects::scan(base);
    let by_folder = projects.by_folder();
    let full = if write.create {
        new_page_path(&inside, &projects)
    } else {
        Some(inside)
    };
    let full = full.ok_or(StoreError::Invalid("invalid_path"))?;
    if !is_writable_folder(&full, &by_folder) {
        return Err(StoreError::Invalid("reserved_path"));
    }
    if write.body.len() as u64 > MAX_BYTES {
        return Err(StoreError::Invalid("too_large"));
    }
    let properties = match write.properties {
        None => None,
        Some(encoded) => Some(
            input(encoded)
                .flatten()
                .ok_or(StoreError::Invalid("invalid_properties"))?,
        ),
    };
    let title = write.title.map(|title| trim(&units(title)).to_vec());
    if title
        .as_ref()
        .is_some_and(|title| code_points(title) > TITLE_LIMIT)
    {
        return Err(StoreError::Invalid("invalid_title"));
    }
    let now = iso_string(now_ms()).unwrap_or_default();
    let body = units(write.body);
    if write.create {
        let title = match title.filter(|title| !title.is_empty()) {
            Some(title) => title,
            None => {
                let from_body = title_from_body(&body);
                if from_body.is_empty() {
                    units(stem(&full))
                } else {
                    from_body
                }
            }
        };
        let source = encode(
            &format!("page_{}", write.id),
            &title,
            &now,
            properties.as_ref().map_or(Source::Empty, Source::Input),
            &body,
            false,
        )?;
        too_large(&source)?;
        let (done, path) = create(base, &full, source.as_bytes())?;
        if !done {
            return Err(StoreError::Conflict("exists"));
        }
        effects.forget.push(path);
        return decode(&full, &source, &by_folder, source.clone().into_bytes());
    }
    let current = read_page(base, &full, &by_folder)?;
    if write
        .expected
        .is_some_and(|expected| expected != current.revision)
    {
        return Err(StoreError::Conflict("stale"));
    }
    let now_value = now_ms();
    let updated_at = match parse_ms(&current.info.updated_at) {
        Some(previous) if previous >= now_value => iso_string(previous + 1.0).unwrap_or(now),
        _ => now,
    };
    let title = title
        .filter(|title| !title.is_empty())
        .unwrap_or_else(|| current.info.title.clone());
    let source = encode(
        &current.info.id,
        &title,
        &updated_at,
        properties
            .as_ref()
            .map_or(Source::Data(&current), Source::Input),
        &body,
        current.bom,
    )?;
    too_large(&source)?;
    keep_version(base, &full, &current, effects)?;
    let (done, path) = write_if_unchanged(base, &full, source.as_bytes(), &current.bytes)?;
    if !done {
        return Err(StoreError::Conflict("stale"));
    }
    effects.forget.push(path);
    decode(&full, &source, &by_folder, source.clone().into_bytes())
}

pub fn remove_page(
    base: &Path,
    relative: &str,
    expected: &str,
    effects: &mut Effects,
) -> Result<(), StoreError> {
    let projects = Projects::scan(base);
    let by_folder = projects.by_folder();
    if !is_writable_folder(relative, &by_folder) {
        return Err(StoreError::Invalid("reserved_path"));
    }
    let current = read_page(base, relative, &by_folder)?;
    if current.revision != expected {
        return Err(StoreError::Conflict("stale"));
    }
    keep_version(base, relative, &current, effects)?;
    effects.forget.push(remove(base, relative)?);
    Ok(())
}

pub fn history(base: &Path, relative: &str) -> Result<String, StoreError> {
    let mut out = String::from("[");
    for (at, name) in versions(base, relative)?
        .iter()
        .take(HISTORY_LIMIT)
        .enumerate()
    {
        if at > 0 {
            out.push(',');
        }
        let ms: f64 = name[..13].parse().unwrap_or(f64::NAN);
        out.push_str("{\"revision\":");
        encode_units(&mut out, &units(name));
        out.push_str(",\"updatedAt\":");
        let iso = iso_string(ms).ok_or(StoreError::Invalid("invalid_revision"))?;
        encode_units(&mut out, &units(&iso));
        out.push('}');
    }
    out.push(']');
    Ok(out)
}

pub fn version(base: &Path, relative: &str, revision: &str) -> Result<String, StoreError> {
    if !is_revision(revision) {
        return Err(StoreError::Invalid("invalid_revision"));
    }
    let bytes = read_file(
        base,
        &format!("{}/{revision}.md", history_folder(relative)),
        MAX_BYTES,
    )?
    .ok_or(StoreError::Missing)?;
    let raw = String::from_utf8_lossy(&bytes).into_owned();
    let page = decode(relative, &raw, &ByFolder::empty(), Vec::new())?;
    let mut out = String::from("{\"revision\":");
    encode_units(&mut out, &units(revision));
    out.push_str(",\"body\":");
    encode_units(&mut out, &page.body);
    out.push('}');
    Ok(out)
}

fn every_page(base: &Path, by_folder: &ByFolder, effects: &mut Effects) -> Vec<Page> {
    markdown_files(base)
        .into_iter()
        .filter(|file| is_listed(file, by_folder))
        .filter_map(|file| {
            let relative = text_of(&file);
            match read_page(base, &relative, by_folder) {
                Ok(page) => Some(page),
                Err(error) => {
                    effects.warnings.push((
                        "Skipping unreadable vault page",
                        relative,
                        error.code(),
                    ));
                    None
                }
            }
        })
        .collect()
}

pub fn folder_pages(base: &Path, name: &str, effects: &mut Effects) -> Vec<Page> {
    let wanted = lowercase(&units(name));
    let folders: Vec<String> = vault_files::entries(base)
        .unwrap_or_default()
        .into_iter()
        .filter(|entry| {
            matches!(entry.kind, Kind::Directory) && lowercase(&units(&entry.name)) == wanted
        })
        .map(|entry| entry.name)
        .collect();
    if folders.is_empty() {
        return Vec::new();
    }
    let by_folder = Projects::scan(base).by_folder();
    let files: Vec<Vec<u16>> = folders
        .iter()
        .flat_map(|folder| {
            markdown_files(&base.join(folder))
                .into_iter()
                .map(move |file| {
                    let mut path = units(folder);
                    path.push(SLASH);
                    path.extend(file);
                    path
                })
        })
        .collect();
    files
        .into_iter()
        .filter(|file| is_listed(file, &by_folder))
        .filter_map(|file| {
            let relative = text_of(&file);
            match read_page(base, &relative, &by_folder) {
                Ok(page) => Some(page),
                Err(error) => {
                    effects.warnings.push((
                        "Skipping unreadable vault page",
                        relative,
                        error.code(),
                    ));
                    None
                }
            }
        })
        .collect()
}

fn move_history(base: &Path, from: &str, to: &str) -> Result<(), StoreError> {
    for version in versions(base, from)? {
        let source = format!("{}/{version}.md", history_folder(from));
        let Ok(Some(bytes)) = read_file(base, &source, u64::MAX) else {
            continue;
        };
        create(
            base,
            &format!("{}/{version}.md", history_folder(to)),
            &bytes,
        )?;
        remove(base, &source)?;
    }
    Ok(())
}

pub enum Target<'a> {
    Same,
    Root,
    Folder(&'a str),
}

pub struct Move<'a> {
    pub expected: &'a str,
    pub title: Option<&'a str>,
    pub target: Target<'a>,
}

pub fn move_page(
    base: &Path,
    relative: &str,
    input: Move,
    effects: &mut Effects,
) -> Result<(Page, usize), StoreError> {
    let projects = Projects::scan(base);
    if !is_writable_folder(relative, &projects.by_folder()) {
        return Err(StoreError::Invalid("reserved_path"));
    }
    let current = read_page(base, relative, &projects.by_folder())?;
    if current.revision != input.expected {
        return Err(StoreError::Conflict("stale"));
    }
    let title = match input.title {
        None => current.info.title.clone(),
        Some(title) => trim(&units(title)).to_vec(),
    };
    if title.is_empty() || code_points(&title) > TITLE_LIMIT {
        return Err(StoreError::Invalid("invalid_title"));
    }
    let name = match input.title {
        None => basename(relative).to_string(),
        Some(_) => file_name_for(&text_of(&title)).ok_or(StoreError::Invalid("invalid_title"))?,
    };
    let here = dirname(relative);
    let folder = match input.target {
        Target::Same if here == "." => "",
        Target::Same => here,
        Target::Root => "",
        Target::Folder(folder) => folder,
    };
    let next = if folder.is_empty() {
        name
    } else {
        format!("{folder}/{name}")
    };
    let after = Projects::scan(base);
    let by_folder = after.by_folder();
    if !is_path(&next) || !is_writable_folder(&next, &by_folder) {
        return Err(StoreError::Invalid("invalid_path"));
    }
    let same_place = fold(&next) == fold(relative);
    if same_place && title == current.info.title {
        return Err(StoreError::Invalid("unchanged"));
    }
    let now = || iso_string(now_ms()).unwrap_or_default();
    let source = encode(
        &current.info.id,
        &title,
        &now(),
        Source::Data(&current),
        &current.body,
        current.bom,
    )?;
    if same_place {
        let (done, path) = write_if_unchanged(base, relative, source.as_bytes(), &current.bytes)?;
        if !done {
            return Err(StoreError::Conflict("stale"));
        }
        effects.forget.push(path);
    } else {
        let (done, path) = create(base, &next, source.as_bytes())?;
        if !done {
            return Err(StoreError::Conflict("exists"));
        }
        effects.forget.push(remove(base, relative)?);
        effects.forget.push(path);
        if let Err(error) = move_history(base, relative, &next) {
            effects.warnings.push((
                "Could not move page history",
                relative.to_string(),
                error.code(),
            ));
        }
    }
    let page = decode(&next, &source, &by_folder, source.clone().into_bytes())?;
    let old_keys = page_keys(&units(&current.info.path), &current.info.title);
    let new_keys: HashSet<Vec<u16>> = page_keys(&units(&page.info.path), &page.info.title)
        .into_iter()
        .collect();
    let others: Vec<Page> = every_page(base, &by_folder, effects)
        .into_iter()
        .filter(|other| other.info.path != next)
        .collect();
    let other_keys: HashSet<Vec<u16>> = others
        .iter()
        .flat_map(|other| page_keys(&units(&other.info.path), &other.info.title))
        .collect();
    let stale: HashSet<Vec<u16>> = old_keys
        .into_iter()
        .filter(|key| !new_keys.contains(key) && !other_keys.contains(key))
        .collect();
    let mut updated = 0;
    for other in &others {
        let Some((body, count)) = rewrite(&other.body, &stale, &title) else {
            continue;
        };
        let saved = encode(
            &other.info.id,
            &other.info.title,
            &now(),
            Source::Data(other),
            &body,
            other.bom,
        )
        .and_then(|content| {
            keep_version(base, &other.info.path, other, effects)?;
            let (done, path) =
                write_if_unchanged(base, &other.info.path, content.as_bytes(), &other.bytes)?;
            effects.forget.push(path);
            if done {
                Ok(())
            } else {
                Err(StoreError::Conflict("stale_content"))
            }
        });
        match saved {
            Ok(()) => updated += count,
            Err(error) => effects.warnings.push((
                "Could not update a link to a moved page",
                other.info.path.clone(),
                error.code(),
            )),
        }
    }
    Ok((page, updated))
}

pub fn effects_json(effects: &Effects) -> String {
    let mut out = String::from("\"forget\":[");
    for (at, path) in effects.forget.iter().enumerate() {
        if at > 0 {
            out.push(',');
        }
        encode_units(&mut out, &units(path));
    }
    out.push_str("],\"warnings\":[");
    for (at, (message, path, error)) in effects.warnings.iter().enumerate() {
        if at > 0 {
            out.push(',');
        }
        let mut item = Vec::new();
        item.push(b'[');
        write_string(&mut item, message);
        item.push(b',');
        write_string(&mut item, path);
        item.push(b',');
        write_string(&mut item, error);
        item.push(b']');
        out.push_str(&String::from_utf8_lossy(&item));
    }
    out.push(']');
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn names_files_like_the_title() {
        assert_eq!(file_name_for(" a/b?c. ").as_deref(), Some("a b c.md"));
        assert_eq!(file_name_for("..."), None);
        assert_eq!(
            file_name_for("Cafe\u{301}").as_deref(),
            Some("Caf\u{e9}.md")
        );
    }

    #[test]
    fn new_page_names_use_nfc_and_the_project_folder() {
        let nfc = "Caf\u{e9}";
        let nfd = "Cafe\u{301}";
        let projects = Projects {
            pairs: vec![("project_1".into(), nfd.into())],
        };
        let none = Projects { pairs: Vec::new() };
        assert_eq!(
            new_page_path(&format!("{nfc}/{nfd}.md"), &projects),
            Some(format!("{nfd}/{nfc}.md"))
        );
        assert_eq!(
            new_page_path(&format!("{nfd}.md"), &projects),
            Some(format!("{nfc}.md"))
        );
        assert_eq!(
            new_page_path(&format!("{nfd}/{nfd}.md"), &none),
            Some(format!("{nfd}/{nfc}.md"))
        );
        for refused in ["Plan .md", "Plan..md", "a/Plan .md"] {
            assert_eq!(new_page_path(refused, &none), None);
            assert!(is_path(refused));
        }
    }

    #[test]
    fn encodes_and_decodes_pages() {
        let raw = "---\ntitle: Plan\ntags: [a, b]\n2: two\n---\nBody\n";
        let page = decode(
            "A/Plan.md",
            raw,
            &ByFolder::empty(),
            raw.as_bytes().to_vec(),
        )
        .unwrap();
        assert_eq!(text_of(&page.info.title), "Plan");
        let source = encode(
            "x",
            &units("New"),
            "2026-01-01T00:00:00.000Z",
            Source::Data(&page),
            &page.body,
            true,
        )
        .unwrap();
        assert_eq!(
            source,
            "\u{feff}---\n'2': two\nid: x\ntitle: New\ntags:\n  - a\n  - b\nupdated_at: '2026-01-01T00:00:00.000Z'\n---\nBody\n"
        );
    }
}
