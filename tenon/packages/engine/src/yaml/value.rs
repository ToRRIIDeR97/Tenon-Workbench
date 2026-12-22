use std::collections::{BTreeMap, HashMap};
use std::hash::{Hash, Hasher};

#[derive(Debug, Clone)]
pub enum Piece {
    Units(Vec<u16>),
    Date(f64),
}

fn second(ms: f64) -> Option<i64> {
    ms.is_finite().then(|| (ms / 1000.0).floor() as i64)
}

impl PartialEq for Piece {
    fn eq(&self, other: &Self) -> bool {
        match (self, other) {
            (Piece::Units(left), Piece::Units(right)) => left == right,
            (Piece::Date(left), Piece::Date(right)) => second(*left) == second(*right),
            _ => false,
        }
    }
}

impl Eq for Piece {}

impl Hash for Piece {
    fn hash<H: Hasher>(&self, state: &mut H) {
        match self {
            Piece::Units(units) => {
                0u8.hash(state);
                units.hash(state);
            }
            Piece::Date(ms) => {
                1u8.hash(state);
                second(*ms).hash(state);
            }
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Hash)]
pub enum Text {
    Plain(Vec<u16>),
    Mixed(Vec<Piece>),
}

impl Default for Text {
    fn default() -> Self {
        Text::Plain(Vec::new())
    }
}

impl Text {
    pub fn units(units: &[u16]) -> Text {
        Text::Plain(units.to_vec())
    }

    pub fn ascii(value: &str) -> Text {
        Text::Plain(value.encode_utf16().collect())
    }

    pub fn date(ms: f64) -> Text {
        Text::Mixed(vec![Piece::Date(ms)])
    }

    pub fn push_units(&mut self, units: &[u16]) {
        if units.is_empty() {
            return;
        }
        match self {
            Text::Plain(plain) => plain.extend_from_slice(units),
            Text::Mixed(pieces) => match pieces.last_mut() {
                Some(Piece::Units(last)) => last.extend_from_slice(units),
                _ => pieces.push(Piece::Units(units.to_vec())),
            },
        }
    }

    fn push_date(&mut self, ms: f64) {
        if let Text::Plain(plain) = self {
            let head = std::mem::take(plain);
            *self = Text::Mixed(if head.is_empty() {
                Vec::new()
            } else {
                vec![Piece::Units(head)]
            });
        }
        if let Text::Mixed(pieces) = self {
            pieces.push(Piece::Date(ms));
        }
    }

    pub fn push_text(&mut self, other: &Text) {
        match other {
            Text::Plain(units) => self.push_units(units),
            Text::Mixed(pieces) => {
                for piece in pieces {
                    match piece {
                        Piece::Units(units) => self.push_units(units),
                        Piece::Date(ms) => self.push_date(*ms),
                    }
                }
            }
        }
    }

    pub fn plain(&self) -> Option<&[u16]> {
        match self {
            Text::Plain(units) => Some(units),
            Text::Mixed(_) => None,
        }
    }

    fn array_index(&self) -> Option<u32> {
        let units = self.plain()?;
        if units.is_empty() || units.len() > 10 || (units[0] == b'0' as u16 && units.len() > 1) {
            return None;
        }
        let mut value: u64 = 0;
        for unit in units {
            if !(b'0' as u16..=b'9' as u16).contains(unit) {
                return None;
            }
            value = value * 10 + (*unit - b'0' as u16) as u64;
        }
        (value < u32::MAX as u64).then_some(value as u32)
    }
}

#[derive(Debug, Clone, PartialEq)]
pub enum Value {
    Undefined,
    Null,
    Bool(bool),
    Number(f64),
    String(Text),
    Node(usize),
}

#[derive(Debug, Clone, Default)]
pub struct Object {
    indexed: BTreeMap<u32, Value>,
    named: Vec<(Text, Value)>,
    lookup: Option<HashMap<Text, usize>>,
}

const LOOKUP_THRESHOLD: usize = 16;

impl Object {
    fn position(&self, key: &Text) -> Option<usize> {
        match &self.lookup {
            Some(lookup) => lookup.get(key).copied(),
            None => self.named.iter().position(|(name, _)| name == key),
        }
    }

    pub fn has(&self, key: &Text) -> bool {
        match key.array_index() {
            Some(index) => self.indexed.contains_key(&index),
            None => self.position(key).is_some(),
        }
    }

    pub fn get(&self, key: &Text) -> Option<&Value> {
        match key.array_index() {
            Some(index) => self.indexed.get(&index),
            None => self.position(key).map(|at| &self.named[at].1),
        }
    }

    pub fn set(&mut self, key: Text, value: Value) {
        if let Some(index) = key.array_index() {
            self.indexed.insert(index, value);
            return;
        }
        if let Some(at) = self.position(&key) {
            self.named[at].1 = value;
            return;
        }
        if let Some(lookup) = &mut self.lookup {
            lookup.insert(key.clone(), self.named.len());
        }
        self.named.push((key, value));
        if self.lookup.is_none() && self.named.len() >= LOOKUP_THRESHOLD {
            self.lookup = Some(
                self.named
                    .iter()
                    .enumerate()
                    .map(|(at, (name, _))| (name.clone(), at))
                    .collect(),
            );
        }
    }

    pub fn len(&self) -> usize {
        self.indexed.len() + self.named.len()
    }

    pub fn is_empty(&self) -> bool {
        self.len() == 0
    }

    pub fn entries(&self) -> Vec<(Text, Value)> {
        self.indexed
            .iter()
            .map(|(index, value)| (Text::ascii(&index.to_string()), value.clone()))
            .chain(self.named.iter().cloned())
            .collect()
    }
}

#[derive(Debug, Clone)]
pub enum Node {
    Array(Vec<Value>),
    Object(Object),
    Date(f64),
    Binary(Vec<u8>),
}

#[derive(Debug, Default)]
pub struct Graph {
    pub nodes: Vec<Node>,
}

impl Graph {
    pub fn add(&mut self, node: Node) -> Value {
        self.nodes.push(node);
        Value::Node(self.nodes.len() - 1)
    }

    pub fn node(&self, value: &Value) -> Option<&Node> {
        match value {
            Value::Node(id) => self.nodes.get(*id),
            _ => None,
        }
    }

    pub fn entries(&self, value: &Value) -> Vec<(Text, Value)> {
        match self.node(value) {
            Some(Node::Object(object)) => object.entries(),
            Some(Node::Array(items)) => indexed(items.iter().cloned()),
            Some(Node::Binary(bytes)) => {
                indexed(bytes.iter().map(|byte| Value::Number(*byte as f64)))
            }
            _ => Vec::new(),
        }
    }

    pub fn encode(&self, root: &Value) -> String {
        let mut order = Vec::new();
        let mut ids = vec![usize::MAX; self.nodes.len()];
        let mut visit = |value: &Value, order: &mut Vec<usize>| {
            if let Value::Node(id) = value {
                if ids[*id] == usize::MAX {
                    ids[*id] = order.len();
                    order.push(*id);
                }
            }
        };
        visit(root, &mut order);
        let mut at = 0;
        while at < order.len() {
            match &self.nodes[order[at]] {
                Node::Array(items) => items.iter().for_each(|item| visit(item, &mut order)),
                Node::Object(object) => object
                    .indexed
                    .values()
                    .chain(object.named.iter().map(|(_, value)| value))
                    .for_each(|value| visit(value, &mut order)),
                _ => {}
            }
            at += 1;
        }
        let mut out = String::with_capacity(64 + order.len() * 64);
        out.push('[');
        encode_value(&mut out, root, &ids);
        for id in order {
            out.push(',');
            match &self.nodes[id] {
                Node::Array(items) => {
                    out.push_str("[\"a\"");
                    for item in items {
                        out.push(',');
                        encode_value(&mut out, item, &ids);
                    }
                    out.push(']');
                }
                Node::Object(object) => {
                    out.push_str("[\"o\"");
                    for (index, value) in &object.indexed {
                        out.push_str(",\"");
                        push_integer(&mut out, *index as i64);
                        out.push_str("\",");
                        encode_value(&mut out, value, &ids);
                    }
                    for (key, value) in &object.named {
                        out.push(',');
                        encode_text(&mut out, key);
                        out.push(',');
                        encode_value(&mut out, value, &ids);
                    }
                    out.push(']');
                }
                Node::Date(ms) => {
                    out.push_str("[\"d\",");
                    encode_ms(&mut out, *ms);
                    out.push(']');
                }
                Node::Binary(bytes) => {
                    out.push_str("[\"b\"");
                    for byte in bytes {
                        out.push(',');
                        push_integer(&mut out, *byte as i64);
                    }
                    out.push(']');
                }
            }
        }
        out.push(']');
        out
    }
}

fn push_integer(out: &mut String, value: i64) {
    use std::fmt::Write;
    let _ = write!(out, "{value}");
}

fn push_number(out: &mut String, value: f64) {
    if value.fract() == 0.0 && value.abs() < 9e15 {
        push_integer(out, value as i64);
    } else {
        out.push_str(&crate::json::js_number(value));
    }
}

fn indexed(values: impl Iterator<Item = Value>) -> Vec<(Text, Value)> {
    values
        .enumerate()
        .map(|(index, value)| (Text::ascii(&index.to_string()), value))
        .collect()
}

fn encode_ms(out: &mut String, ms: f64) {
    if ms.is_finite() {
        push_number(out, ms);
    } else {
        out.push_str("null");
    }
}

fn encode_value(out: &mut String, value: &Value, ids: &[usize]) {
    match value {
        Value::Undefined => out.push_str("[\"u\"]"),
        Value::Null => out.push_str("null"),
        Value::Bool(true) => out.push_str("true"),
        Value::Bool(false) => out.push_str("false"),
        Value::Number(number) => {
            if number.is_nan() {
                out.push_str("[\"n\",\"NaN\"]");
            } else if number.is_infinite() {
                out.push_str(if *number > 0.0 {
                    "[\"n\",\"Infinity\"]"
                } else {
                    "[\"n\",\"-Infinity\"]"
                });
            } else if *number == 0.0 && number.is_sign_negative() {
                out.push_str("[\"n\",\"-0\"]");
            } else {
                push_number(out, *number);
            }
        }
        Value::String(text) => encode_text(out, text),
        Value::Node(id) => {
            out.push('[');
            push_integer(out, ids[*id] as i64);
            out.push(']');
        }
    }
}

fn encode_text(out: &mut String, text: &Text) {
    if let Some(units) = text.plain() {
        encode_units(out, units);
        return;
    }
    let Text::Mixed(pieces) = text else {
        return;
    };
    out.push_str("[\"s\"");
    for piece in pieces {
        out.push(',');
        match piece {
            Piece::Units(units) => encode_units(out, units),
            Piece::Date(ms) => encode_ms(out, *ms),
        }
    }
    out.push(']');
}

pub fn encode_units(out: &mut String, units: &[u16]) {
    out.push('"');
    for decoded in char::decode_utf16(units.iter().copied()) {
        match decoded {
            Ok('"') => out.push_str("\\\""),
            Ok('\\') => out.push_str("\\\\"),
            Ok('\n') => out.push_str("\\n"),
            Ok('\r') => out.push_str("\\r"),
            Ok('\t') => out.push_str("\\t"),
            Ok('\u{8}') => out.push_str("\\b"),
            Ok('\u{c}') => out.push_str("\\f"),
            Ok(c) if (c as u32) < 0x20 => {
                use std::fmt::Write;
                let _ = write!(out, "\\u{:04x}", c as u32);
            }
            Ok(c) => out.push(c),
            Err(error) => out.push_str(&format!("\\u{:04x}", error.unpaired_surrogate())),
        }
    }
    out.push('"');
}

pub fn number_text(value: f64) -> String {
    if value.is_nan() {
        "NaN".into()
    } else if value.is_infinite() {
        if value > 0.0 {
            "Infinity".into()
        } else {
            "-Infinity".into()
        }
    } else {
        crate::json::js_number(value)
    }
}
