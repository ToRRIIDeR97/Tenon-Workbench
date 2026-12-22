use std::collections::HashSet;

use crate::frontmatter;
use crate::json::js_number;
use crate::knowledge::vault_pages::{
    array_index, code_points, entries_of, item_of, lookup, shapes_of, text_units, trim, units,
};
use crate::knowledge::wiki_links::lowercase;
use crate::yaml::dump::{self, iso_string, Item, Shape};
use crate::yaml::value::{encode_units, Graph, Node, Value};

const MANAGED: &str = ".tenon/projects";
const LEGACY: &str = "projects";
const STATUSES: [&str; 3] = ["active", "paused", "archived"];
const BOM: u16 = 0xFEFF;

type Text = Vec<u16>;
type Failure = &'static str;

#[derive(Debug, Clone, PartialEq)]
pub enum Opt {
    Undefined,
    Null,
    Text(Text),
}

#[derive(Debug, Clone, PartialEq)]
pub struct Place {
    pub workspace_id: Option<Text>,
    pub display_path: Text,
    pub path: Option<Text>,
}

#[derive(Debug, Clone, PartialEq)]
pub enum Where {
    Undefined,
    Null,
    Place(Place),
}

#[derive(Debug, Clone, PartialEq)]
pub struct Card {
    pub id: Text,
    pub folder: Text,
    pub name: Text,
    pub outcome: Text,
    pub template_id: Opt,
    pub instructions: Text,
    pub status: Text,
    pub progress: f64,
    pub next_milestone: Opt,
    pub blocker: Opt,
    pub tags: Vec<Text>,
    pub location: Where,
    pub cover: Option<Text>,
    pub icon: Option<Text>,
    pub cover_frame: Option<[f64; 3]>,
    pub icon_frame: Option<[f64; 3]>,
    pub created_at: Text,
    pub updated_at: Text,
}

fn is(text: &[u16], literal: &str) -> bool {
    text.iter().copied().eq(literal.encode_utf16())
}

fn ascii(text: &[u16], wanted: impl Fn(u8) -> bool) -> bool {
    text.iter().all(|unit| *unit < 0x80 && wanted(*unit as u8))
}

fn valid_id(id: &[u16]) -> bool {
    id.len() > 8
        && ascii(&id[..8], |byte| byte.is_ascii_alphabetic() || byte == b'_')
        && lowercase(&id[..8]) == units("project_")
        && ascii(&id[8..], |byte| byte.is_ascii_alphanumeric())
}

fn image_name(name: &[u16], stem: &str) -> bool {
    ["png", "jpg", "gif", "webp"]
        .iter()
        .any(|kind| is(name, &format!("{stem}.{kind}")))
}

pub fn managed_folder(id: &[u16]) -> Text {
    let mut out = units(MANAGED);
    out.push(b'/' as u16);
    out.extend_from_slice(id);
    out
}

fn legacy_folder(id: &[u16]) -> Text {
    let mut out = units(LEGACY);
    out.push(b'/' as u16);
    out.extend_from_slice(id);
    out
}

fn within(value: f64, min: f64, max: f64) -> bool {
    value.is_finite() && value >= min && value <= max
}

pub fn valid_frame(frame: &[f64; 3]) -> bool {
    within(frame[0], 0.0, 100.0) && within(frame[1], 0.0, 100.0) && within(frame[2], 1.0, 4.0)
}

pub fn is_status(status: &[u16]) -> bool {
    STATUSES.iter().any(|name| is(status, name))
}

pub fn validate(card: &Card) -> Result<(), Failure> {
    if !valid_id(&card.id)
        || (card.folder != managed_folder(&card.id) && card.folder != legacy_folder(&card.id))
    {
        return Err("invalid_id");
    }
    if card.name.is_empty() || code_points(&card.name) > 200 {
        return Err("invalid_name");
    }
    if card.outcome.is_empty() || code_points(&card.outcome) > 4_000 {
        return Err("invalid_outcome");
    }
    if code_points(&card.instructions) > 16_000 {
        return Err("invalid_instructions");
    }
    let progress = card.progress;
    if !progress.is_finite() || progress.trunc() != progress || !(0.0..=100.0).contains(&progress) {
        return Err("invalid_progress");
    }
    let long = |value: &Opt| matches!(value, Opt::Text(text) if !text.is_empty() && code_points(text) > 1_000);
    if long(&card.next_milestone) || long(&card.blocker) {
        return Err("invalid_summary");
    }
    let mut seen = HashSet::new();
    for tag in &card.tags {
        if tag.is_empty() || code_points(tag) > 80 || !seen.insert(lowercase(tag)) {
            return Err("invalid_tags");
        }
    }
    if let Where::Place(place) = &card.location {
        let filled =
            |value: &Option<Text>| value.as_deref().is_some_and(|text| !trim(text).is_empty());
        if trim(&place.display_path).is_empty()
            || !(filled(&place.workspace_id) || filled(&place.path))
        {
            return Err("invalid_location");
        }
    }
    if card
        .cover
        .as_ref()
        .is_some_and(|cover| !cover.is_empty() && !image_name(cover, "cover"))
    {
        return Err("invalid_cover");
    }
    if card
        .icon
        .as_ref()
        .is_some_and(|icon| !icon.is_empty() && !image_name(icon, "icon"))
    {
        return Err("invalid_icon");
    }
    if [&card.cover_frame, &card.icon_frame]
        .iter()
        .any(|frame| frame.as_ref().is_some_and(|frame| !valid_frame(frame)))
    {
        return Err("invalid_frame");
    }
    Ok(())
}

fn first_paragraph(body: &[u16]) -> Text {
    let text = String::from_utf16_lossy(body);
    let lines: Vec<Vec<u16>> = text
        .split('\n')
        .map(|line| line.strip_suffix('\r').unwrap_or(line))
        .map(|line| trim(&units(line)).to_vec())
        .collect();
    let hash = b'#' as u16;
    let Some(start) = lines
        .iter()
        .position(|line| !line.is_empty() && line[0] != hash)
    else {
        return Vec::new();
    };
    let mut out = Vec::new();
    for (at, line) in lines[start..].iter().enumerate() {
        if line.is_empty() || line[0] == hash {
            break;
        }
        if at > 0 {
            out.push(b' ' as u16);
        }
        out.extend_from_slice(line);
    }
    out
}

fn string(value: Option<&Value>) -> Option<Text> {
    match value {
        Some(Value::String(text)) => Some(text_units(text)),
        _ => None,
    }
}

fn opt(value: Option<&Value>) -> Result<Opt, Failure> {
    match value {
        None | Some(Value::Undefined) => Ok(Opt::Undefined),
        Some(Value::Null) => Ok(Opt::Null),
        Some(Value::String(text)) => Ok(Opt::Text(text_units(text))),
        _ => Err("invalid_card"),
    }
}

fn properties(value: &Value, graph: &Graph) -> Vec<(Vec<u16>, Value)> {
    match graph.node(value) {
        Some(Node::Object(_)) => graph
            .entries(value)
            .into_iter()
            .map(|(key, value)| (text_units(&key), value))
            .collect(),
        _ => Vec::new(),
    }
}

fn frame(value: Option<&Value>, graph: &Graph) -> Option<[f64; 3]> {
    let value = value?;
    let entries = match graph.node(value) {
        Some(Node::Object(_) | Node::Array(_)) => properties(value, graph),
        _ => return None,
    };
    let number = |key| match lookup(&entries, key) {
        Some(Value::Number(number)) => Some(*number),
        _ => None,
    };
    let frame = [number("x")?, number("y")?, number("zoom")?];
    valid_frame(&frame).then_some(frame)
}

fn date_string(value: Option<&Value>, graph: &Graph) -> Result<Text, Failure> {
    match value {
        Some(Value::String(text)) => Ok(text_units(text)),
        Some(value) => match graph.node(value) {
            Some(Node::Date(ms)) => iso_string(*ms).map(|iso| units(&iso)).ok_or("invalid_card"),
            _ => Ok(Vec::new()),
        },
        None => Ok(Vec::new()),
    }
}

fn either<'a>(entries: &'a [(Vec<u16>, Value)], key: &str, fallback: &str) -> Option<&'a Value> {
    match lookup(entries, key) {
        None | Some(Value::Undefined) | Some(Value::Null) => lookup(entries, fallback),
        found => found,
    }
}

fn place(value: Option<&Value>, graph: &Graph) -> Result<Where, Failure> {
    let value = match value {
        None | Some(Value::Undefined) => return Ok(Where::Undefined),
        Some(Value::Null) => return Ok(Where::Null),
        Some(value) => value,
    };
    if !matches!(graph.node(value), Some(Node::Object(_))) {
        return Err("invalid_card");
    }
    let entries = properties(value, graph);
    let optional = |key| match lookup(&entries, key) {
        None | Some(Value::Undefined) => Ok(None),
        Some(Value::String(text)) => Ok(Some(text_units(text))),
        _ => Err("invalid_card"),
    };
    Ok(Where::Place(Place {
        workspace_id: optional("workspaceId")?,
        display_path: string(lookup(&entries, "displayPath")).ok_or("invalid_card")?,
        path: optional("path")?,
    }))
}

pub fn decode_data(
    data: &Value,
    graph: &Graph,
    content: &[u16],
    path: &str,
) -> Result<Card, Failure> {
    let entries = entries_of(data, graph);
    let get = |key| lookup(&entries, key);
    let version = match get("version") {
        Some(Value::Number(number)) => *number,
        _ => 1.0,
    };
    if version > 2.0 {
        return Err("unsupported_version");
    }
    let location = match (string(get("workspace_id")), string(get("workspace_path"))) {
        (Some(workspace_id), Some(display_path)) if version == 1.0 => Where::Place(Place {
            workspace_id: Some(workspace_id),
            display_path,
            path: None,
        }),
        _ => place(get("location"), graph)?,
    };
    let id = string(get("id")).ok_or("invalid_card")?;
    let folder = if path.is_empty() || path.starts_with(&format!("{MANAGED}/")) {
        managed_folder(&id)
    } else {
        legacy_folder(&id)
    };
    let status = string(get("status")).ok_or("invalid_card")?;
    if !STATUSES.iter().any(|known| is(&status, known)) {
        return Err("invalid_card");
    }
    let tags = match get("tags").and_then(|value| graph.node(value)) {
        Some(Node::Array(items)) => items
            .iter()
            .map(|item| string(Some(item)).ok_or("invalid_card"))
            .collect::<Result<Vec<_>, _>>()?,
        _ => Vec::new(),
    };
    let image = |key, stem| string(get(key)).filter(|name| image_name(name, stem));
    let card = Card {
        id,
        folder,
        name: string(get("title")).ok_or("invalid_card")?,
        outcome: string(get("outcome")).unwrap_or_else(|| first_paragraph(content)),
        template_id: opt(get("template_id"))?,
        instructions: string(get("instructions")).unwrap_or_default(),
        status,
        progress: match get("progress_percent") {
            Some(Value::Number(number)) => *number,
            _ => 0.0,
        },
        next_milestone: opt(get("next_milestone"))?,
        blocker: opt(get("blocker"))?,
        tags,
        location,
        cover: image("cover", "cover"),
        icon: image("icon", "icon"),
        cover_frame: frame(get("cover_frame"), graph),
        icon_frame: frame(get("icon_frame"), graph),
        created_at: date_string(either(&entries, "created_at", "updated"), graph)?,
        updated_at: date_string(either(&entries, "updated_at", "updated"), graph)?,
    };
    validate(&card)?;
    Ok(card)
}

pub struct Decoded {
    pub card: Card,
    pub body: Text,
}

fn source_units(source: &str) -> Text {
    let all = units(source);
    match all.first() {
        Some(&BOM) => all[1..].to_vec(),
        _ => all,
    }
}

pub fn decode(source: &str, path: &str) -> Result<Decoded, Failure> {
    let units = source_units(source);
    let loaded = frontmatter::load(&units).map_err(|_| "invalid_card")?;
    let body = units[loaded.content..].to_vec();
    let card = decode_data(&loaded.data, &loaded.graph, &body, path)?;
    Ok(Decoded { card, body })
}

#[derive(Clone, Copy, PartialEq)]
enum Unset {
    Omitted,
    Null,
}

impl Unset {
    fn write(self, out: &mut String, key: &str) {
        if self == Unset::Null {
            out.push_str(&format!(",\"{key}\":null"));
        }
    }
}

fn write_opt(out: &mut String, key: &str, value: &Opt, unset: Unset) {
    match value {
        Opt::Undefined => unset.write(out, key),
        Opt::Null => out.push_str(&format!(",\"{key}\":null")),
        Opt::Text(text) => {
            out.push_str(&format!(",\"{key}\":"));
            encode_units(out, text);
        }
    }
}

fn write_frame(out: &mut String, key: &str, frame: &Option<[f64; 3]>, unset: Unset) {
    if let Some([x, y, zoom]) = frame {
        out.push_str(&format!(
            ",\"{key}\":{{\"x\":{},\"y\":{},\"zoom\":{}}}",
            js_number(*x),
            js_number(*y),
            js_number(*zoom)
        ));
    } else {
        unset.write(out, key);
    }
}

pub fn info_json(card: &Card) -> String {
    fields_json(card, Unset::Omitted, Unset::Omitted)
}

pub fn response_json(card: &Card) -> String {
    fields_json(card, Unset::Null, Unset::Null)
}

pub fn created_json(card: &Card) -> String {
    fields_json(card, Unset::Null, Unset::Omitted)
}

fn fields_json(card: &Card, unset: Unset, images: Unset) -> String {
    let mut out = String::from("{\"id\":");
    encode_units(&mut out, &card.id);
    out.push_str(",\"folder\":");
    encode_units(&mut out, &card.folder);
    out.push_str(",\"name\":");
    encode_units(&mut out, &card.name);
    out.push_str(",\"outcome\":");
    encode_units(&mut out, &card.outcome);
    write_opt(&mut out, "templateId", &card.template_id, unset);
    out.push_str(",\"instructions\":");
    encode_units(&mut out, &card.instructions);
    out.push_str(",\"status\":");
    encode_units(&mut out, &card.status);
    out.push_str(",\"progressPercent\":");
    out.push_str(&js_number(card.progress));
    write_opt(&mut out, "nextMilestone", &card.next_milestone, unset);
    write_opt(&mut out, "blocker", &card.blocker, unset);
    out.push_str(",\"tags\":[");
    for (at, tag) in card.tags.iter().enumerate() {
        if at > 0 {
            out.push(',');
        }
        encode_units(&mut out, tag);
    }
    out.push(']');
    match &card.location {
        Where::Undefined => unset.write(&mut out, "location"),
        Where::Null => out.push_str(",\"location\":null"),
        Where::Place(place) => {
            out.push_str(",\"location\":{");
            if let Some(workspace_id) = &place.workspace_id {
                out.push_str("\"workspaceId\":");
                encode_units(&mut out, workspace_id);
                out.push(',');
            }
            out.push_str("\"displayPath\":");
            encode_units(&mut out, &place.display_path);
            if let Some(path) = &place.path {
                out.push_str(",\"path\":");
                encode_units(&mut out, path);
            }
            out.push('}');
        }
    }
    for (key, value) in [("cover", &card.cover), ("icon", &card.icon)] {
        if let Some(value) = value {
            out.push_str(&format!(",\"{key}\":"));
            encode_units(&mut out, value);
        } else {
            images.write(&mut out, key);
        }
    }
    write_frame(&mut out, "coverFrame", &card.cover_frame, images);
    write_frame(&mut out, "iconFrame", &card.icon_frame, images);
    out.push_str(",\"createdAt\":");
    encode_units(&mut out, &card.created_at);
    out.push_str(",\"updatedAt\":");
    encode_units(&mut out, &card.updated_at);
    out.push('}');
    out
}

struct Input<'a> {
    shapes: &'a [Shape],
    entries: &'a [(Vec<u16>, Item)],
}

impl Input<'_> {
    fn get(&self, key: &str) -> Option<&Item> {
        let key = units(key);
        self.entries
            .iter()
            .rev()
            .find(|(name, _)| *name == key)
            .map(|(_, item)| item)
    }

    fn text(&self, key: &str) -> Result<Text, Failure> {
        match self.get(key) {
            Some(Item::String(text)) => Ok(text.clone()),
            _ => Err("invalid_card"),
        }
    }

    fn opt(&self, key: &str) -> Result<Opt, Failure> {
        match self.get(key) {
            None | Some(Item::Undefined) => Ok(Opt::Undefined),
            Some(Item::Null) => Ok(Opt::Null),
            Some(Item::String(text)) => Ok(Opt::Text(text.clone())),
            _ => Err("invalid_card"),
        }
    }

    fn object(&self, item: Option<&Item>) -> Result<Option<Entries>, Failure> {
        match item {
            None | Some(Item::Undefined) | Some(Item::Null) => Ok(None),
            Some(Item::Node(id)) => match self.shapes.get(*id) {
                Some(Shape::Object(entries)) => Ok(Some(entries.clone())),
                _ => Err("invalid_card"),
            },
            _ => Err("invalid_card"),
        }
    }

    fn frame(&self, key: &str) -> Result<Option<[f64; 3]>, Failure> {
        let Some(entries) = self.object(self.get(key))? else {
            return Ok(None);
        };
        let inner = Input {
            shapes: self.shapes,
            entries: &entries,
        };
        let number = |key| match inner.get(key) {
            Some(Item::Number(number)) => *number,
            _ => f64::NAN,
        };
        Ok(Some([number("x"), number("y"), number("zoom")]))
    }

    fn card(&self) -> Result<Card, Failure> {
        let location = match self.object(self.get("location"))? {
            None => Where::Undefined,
            Some(entries) => {
                let inner = Input {
                    shapes: self.shapes,
                    entries: &entries,
                };
                let optional = |key| match inner.get(key) {
                    Some(Item::String(text)) => Some(text.clone()),
                    _ => None,
                };
                Where::Place(Place {
                    workspace_id: optional("workspaceId"),
                    display_path: inner.text("displayPath")?,
                    path: optional("path"),
                })
            }
        };
        let tags = match self.get("tags") {
            Some(Item::Node(id)) => match self.shapes.get(*id) {
                Some(Shape::Array(items)) => items
                    .iter()
                    .map(|item| match item {
                        Item::String(text) => Ok(text.clone()),
                        _ => Err("invalid_card"),
                    })
                    .collect::<Result<Vec<_>, _>>()?,
                _ => return Err("invalid_card"),
            },
            _ => return Err("invalid_card"),
        };
        let image = |key| match self.get(key) {
            Some(Item::String(text)) => Some(text.clone()),
            _ => None,
        };
        Ok(Card {
            id: self.text("id")?,
            folder: self.text("folder")?,
            name: self.text("name")?,
            outcome: self.text("outcome")?,
            template_id: self.opt("templateId")?,
            instructions: self.text("instructions")?,
            status: self.text("status")?,
            progress: match self.get("progressPercent") {
                Some(Item::Number(number)) => *number,
                _ => f64::NAN,
            },
            next_milestone: self.opt("nextMilestone")?,
            blocker: self.opt("blocker")?,
            tags,
            location,
            cover: image("cover"),
            icon: image("icon"),
            cover_frame: self.frame("coverFrame")?,
            icon_frame: self.frame("iconFrame")?,
            created_at: self.text("createdAt")?,
            updated_at: self.text("updatedAt")?,
        })
    }
}

type Entries = Vec<(Text, Item)>;

pub fn card_from_encoded(encoded: &str) -> Result<Card, Failure> {
    let (shapes, root) = dump::decode(&units(encoded)).ok_or("invalid_card")?;
    let Item::Node(id) = root else {
        return Err("invalid_card");
    };
    let Some(Shape::Object(entries)) = shapes.get(id) else {
        return Err("invalid_card");
    };
    Input {
        shapes: &shapes,
        entries,
    }
    .card()
}

struct Root {
    shapes: Vec<Shape>,
    entries: Vec<(Text, Item)>,
}

impl Root {
    fn set(&mut self, key: &str, item: Item) {
        let key = units(key);
        match self.entries.iter_mut().find(|(name, _)| *name == key) {
            Some(slot) => slot.1 = item,
            None => self.entries.push((key, item)),
        }
    }

    fn delete(&mut self, key: &str) {
        let key = units(key);
        self.entries.retain(|(name, _)| *name != key);
    }

    fn node(&mut self, shape: Shape) -> Item {
        self.shapes.push(shape);
        Item::Node(self.shapes.len() - 1)
    }

    fn optional(&mut self, key: &str, item: Option<Item>) {
        match item {
            Some(item) => self.set(key, item),
            None => self.delete(key),
        }
    }

    fn frame(&mut self, frame: &Option<[f64; 3]>) -> Option<Item> {
        frame.map(|[x, y, zoom]| {
            self.node(Shape::Object(vec![
                (units("x"), Item::Number(x)),
                (units("y"), Item::Number(y)),
                (units("zoom"), Item::Number(zoom)),
            ]))
        })
    }
}

fn opt_item(value: &Opt) -> Option<Item> {
    match value {
        Opt::Text(text) => Some(Item::String(text.clone())),
        _ => None,
    }
}

pub fn encode(card: &Card, previous: Option<&str>, body: Option<&str>) -> Result<String, Failure> {
    validate(card)?;
    let (mut root, previous_body) = match previous {
        Some(source) => {
            let units = source_units(source);
            let loaded = frontmatter::load(&units).map_err(|_| "invalid_card")?;
            let entries = entries_of(&loaded.data, &loaded.graph)
                .iter()
                .map(|(key, value)| (key.clone(), item_of(value, 0)))
                .collect();
            (
                Root {
                    shapes: shapes_of(&loaded.graph),
                    entries,
                },
                units[loaded.content..].to_vec(),
            )
        }
        None => (
            Root {
                shapes: Vec::new(),
                entries: Vec::new(),
            },
            Vec::new(),
        ),
    };
    for key in ["workspace_id", "workspace_path", "updated"] {
        root.delete(key);
    }
    root.set("contract", Item::String(units("project_card")));
    root.set("version", Item::Number(2.0));
    root.set("id", Item::String(card.id.clone()));
    root.set("type", Item::String(units("project")));
    root.set("title", Item::String(card.name.clone()));
    root.set("outcome", Item::String(card.outcome.clone()));
    root.set("instructions", Item::String(card.instructions.clone()));
    root.set("status", Item::String(card.status.clone()));
    root.set("progress_percent", Item::Number(card.progress));
    let tags = root.node(Shape::Array(
        card.tags.iter().cloned().map(Item::String).collect(),
    ));
    root.set("tags", tags);
    root.set("created_at", Item::String(card.created_at.clone()));
    root.set("updated_at", Item::String(card.updated_at.clone()));
    root.optional("template_id", opt_item(&card.template_id));
    root.optional("next_milestone", opt_item(&card.next_milestone));
    root.optional("blocker", opt_item(&card.blocker));
    let location = match &card.location {
        Where::Place(place) => {
            let mut entries = Vec::new();
            if let Some(workspace_id) = &place.workspace_id {
                entries.push((units("workspaceId"), Item::String(workspace_id.clone())));
            }
            entries.push((
                units("displayPath"),
                Item::String(place.display_path.clone()),
            ));
            if let Some(path) = &place.path {
                entries.push((units("path"), Item::String(path.clone())));
            }
            Some(root.node(Shape::Object(entries)))
        }
        _ => None,
    };
    root.optional("location", location);
    root.optional("cover", card.cover.clone().map(Item::String));
    root.optional("icon", card.icon.clone().map(Item::String));
    let cover_frame = root.frame(&card.cover_frame);
    root.optional("cover_frame", cover_frame);
    let icon_frame = root.frame(&card.icon_frame);
    root.optional("icon_frame", icon_frame);
    let proto = units("__proto__");
    let mut indexed: Vec<(u32, Text, Item)> = Vec::new();
    let mut named = Vec::new();
    for (key, item) in root.entries {
        if key == proto {
            continue;
        }
        match array_index(&key) {
            Some(index) => indexed.push((index, key, item)),
            None => named.push((key, item)),
        }
    }
    indexed.sort_by_key(|(index, _, _)| *index);
    let mut entries: Vec<(Text, Item)> = indexed
        .into_iter()
        .map(|(_, key, item)| (key, item))
        .collect();
    entries.extend(named);
    let mut shapes = root.shapes;
    shapes.push(Shape::Object(entries));
    let top = Item::Node(shapes.len() - 1);
    let written = frontmatter::write(&shapes, &top).map_err(|_| "invalid_card")?;
    let body = match body {
        Some(body) => units(body),
        None => previous_body,
    };
    let mut out = written;
    out.extend_from_slice(&body);
    if body.last() != Some(&(b'\n' as u16)) {
        out.push(b'\n' as u16);
    }
    Ok(String::from_utf16_lossy(&out))
}

#[cfg(test)]
mod tests {
    use super::*;

    const CARD: &str = "---\ncontract: project_card\nversion: 2\nid: project_01ABC\ntitle: Acme\noutcome: Ship it\nstatus: active\nprogress_percent: 40\ntags: [a, B]\nlocation: {displayPath: ~/acme, workspaceId: w1, extra: 1}\ncover_frame: {zoom: 2, x: 10, y: 20, z: 1}\nupdated_at: 2026-11-02T10:00:00.000Z\n---\n# Acme\n\nBody text\n";

    #[test]
    fn decodes_and_writes_cards() {
        let decoded = decode(CARD, ".tenon/projects/project_01ABC/project.md").unwrap();
        assert_eq!(
            info_json(&decoded.card),
            "{\"id\":\"project_01ABC\",\"folder\":\".tenon/projects/project_01ABC\",\"name\":\"Acme\",\"outcome\":\"Ship it\",\"instructions\":\"\",\"status\":\"active\",\"progressPercent\":40,\"tags\":[\"a\",\"B\"],\"location\":{\"workspaceId\":\"w1\",\"displayPath\":\"~/acme\"},\"coverFrame\":{\"x\":10,\"y\":20,\"zoom\":2},\"createdAt\":\"\",\"updatedAt\":\"2026-11-02T10:00:00.000Z\"}"
        );
        let written = encode(&decoded.card, Some(CARD), None).unwrap();
        assert!(written.contains("location:\n  workspaceId: w1\n  displayPath: ~/acme\n"));
        assert!(written.ends_with("---\n# Acme\n\nBody text\n"));
    }

    #[test]
    fn refuses_invalid_cards() {
        let path = "projects/project_01ABC.md";
        assert_eq!(
            decode("---\nversion: 3\n---\n", path).err(),
            Some("unsupported_version")
        );
        assert_eq!(
            decode("---\nid: project_1\ntitle: A\nstatus: active\n---\n", path).err(),
            Some("invalid_outcome")
        );
        assert_eq!(
            decode(
                "---\nid: project_1\ntitle: A\noutcome: B\nstatus: done\n---\n",
                path
            )
            .err(),
            Some("invalid_card")
        );
        assert_eq!(
            decode(
                "---\nid: project_1\ntitle: A\noutcome: B\nstatus: active\ntags: [x, X]\n---\n",
                path
            )
            .err(),
            Some("invalid_tags")
        );
    }
}
