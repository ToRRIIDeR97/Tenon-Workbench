use serde_json::{json, Value};

use crate::json::{stringify, utf16_len};
use crate::turn::schema::js_text;

const LONGEST_LIST: usize = 100_000;

#[derive(Debug, Clone, PartialEq)]
enum Segment {
    Name(String),
    Index(usize),
}

struct Level {
    segment: Segment,
    list: bool,
    children: usize,
}

pub struct Partial {
    value: Value,
    length: usize,
    levels: Vec<Level>,
    quoted: bool,
    nulls: Vec<Vec<Segment>>,
}

fn segments(path: &str) -> Option<Vec<Segment>> {
    let mut out = Vec::new();
    for part in path.split('.') {
        let Some((name, rest)) = part.split_once('[') else {
            out.push(Segment::Name(part.to_owned()));
            continue;
        };
        if !name.is_empty() {
            out.push(Segment::Name(name.to_owned()));
        }
        for piece in rest.split('[') {
            let digits = piece.split_once(']').map(|(digits, _)| digits);
            let digits = digits.filter(|digits| digits.bytes().all(|byte| byte.is_ascii_digit()));
            if let Some(digits) = digits.filter(|digits| !digits.is_empty()) {
                let index = digits.parse().ok().filter(|index| *index < LONGEST_LIST);
                out.push(Segment::Index(index?));
            }
        }
    }
    Some(out).filter(|out| !out.is_empty())
}

fn step<'a>(value: &'a mut Value, segment: &Segment) -> Option<&'a mut Value> {
    match (value, segment) {
        (Value::Array(items), Segment::Index(index)) => {
            if items.len() <= *index {
                items.resize(index + 1, Value::Null);
            }
            items.get_mut(*index)
        }
        (Value::Object(map), Segment::Index(index)) => {
            Some(map.entry(index.to_string()).or_insert(Value::Null))
        }
        (Value::Object(map), Segment::Name(name)) => {
            Some(map.entry(name.clone()).or_insert(Value::Null))
        }
        _ => None,
    }
}

fn found<'a>(value: &'a Value, path: &[Segment]) -> Option<&'a Value> {
    path.iter().try_fold(value, |value, segment| match segment {
        Segment::Index(index) if value.is_array() => {
            value.get(*index).filter(|value| !value.is_null())
        }
        Segment::Index(index) => value.get(index.to_string()),
        Segment::Name(name) => value.get(name),
    })
}

fn store(value: &mut Value, path: &[Segment], leaf: Value) {
    let mut current = value;
    for (index, segment) in path.iter().enumerate() {
        let Some(next) = step(current, segment) else {
            return;
        };
        current = next;
        if current.is_null() {
            match path.get(index + 1) {
                Some(Segment::Index(_)) => *current = json!([]),
                Some(Segment::Name(_)) => *current = json!({}),
                None => {}
            }
        }
    }
    *current = leaf;
}

impl Partial {
    pub fn new() -> Partial {
        Partial {
            value: json!({}),
            length: 0,
            levels: Vec::new(),
            quoted: false,
            nulls: Vec::new(),
        }
    }

    pub fn take(&mut self, pieces: &[Value]) -> String {
        let mut out = String::new();
        for piece in pieces {
            let path = piece["jsonPath"].as_str().unwrap_or_default();
            let (path, list) = match path.strip_suffix("[]") {
                Some(path) => (path, true),
                None => (path, false),
            };
            let path = path.strip_prefix("$.").unwrap_or(path);
            if path.is_empty() || path == "$" {
                continue;
            }
            if let Some(path) = segments(path) {
                self.piece(piece, &path, list, &mut out);
            }
        }
        self.length += utf16_len(&out);
        out
    }

    fn piece(&mut self, piece: &Value, path: &[Segment], list: bool, out: &mut String) {
        let null = self.nulls.iter().any(|null| null == path);
        let known = found(&self.value, path).or(null.then_some(&Value::Null));
        if let (Some(known), Some(text)) = (known, piece["stringValue"].as_str()) {
            let joined = js_text(known) + text;
            store(&mut self.value, path, joined.into());
            let quoted = stringify(&text.into());
            out.push_str(&quoted[1..quoted.len() - 1]);
            return;
        }
        let given = ["stringValue", "numberValue", "boolValue"];
        let given = given.iter().map(|name| &piece[*name]);
        let given = given.into_iter().find(|value| !value.is_null());
        let given = given.or(piece.get("nullValue").map(|_| &Value::Null));
        let more = piece["willContinue"] == true;
        let Some(given) = given else {
            if known.is_none() && !more {
                let empty = if list { json!([]) } else { json!({}) };
                store(&mut self.value, path, empty);
                self.open(path, list, out);
            }
            return;
        };
        store(&mut self.value, path, given.clone());
        if given.is_null() {
            self.nulls.push(path.to_vec());
        }
        let (leaf, parents) = path.split_last().expect("a path has a segment");
        self.open(parents, matches!(leaf, Segment::Index(_)), out);
        self.name(leaf, out);
        let text = stringify(given);
        if given.is_string() && more {
            out.push_str(&text[..text.len() - 1]);
            self.quoted = true;
        } else {
            out.push_str(&text);
        }
    }

    fn name(&mut self, segment: &Segment, out: &mut String) {
        if let Some(level) = self.levels.last_mut() {
            if level.children > 0 {
                out.push(',');
            }
            level.children += 1;
        }
        if let Segment::Name(name) = segment {
            out.push_str(&stringify(&name.as_str().into()));
            out.push(':');
        }
    }

    fn open(&mut self, path: &[Segment], list: bool, out: &mut String) {
        if std::mem::take(&mut self.quoted) {
            out.push('"');
        }
        if self.levels.is_empty() {
            self.levels.push(Level {
                segment: Segment::Name(String::new()),
                list: false,
                children: 0,
            });
            out.push('{');
        }
        let shared = self.levels[1..].iter().zip(path);
        let shared = shared.take_while(|(level, segment)| level.segment == **segment);
        let shared = shared.count();
        for level in self.levels.drain(shared + 1..).rev() {
            out.push(if level.list { ']' } else { '}' });
        }
        for (index, segment) in path.iter().enumerate().skip(shared) {
            self.name(segment, out);
            let next = path.get(index + 1);
            let list = next.map_or(list, |next| matches!(next, Segment::Index(_)));
            out.push(if list { '[' } else { '{' });
            self.levels.push(Level {
                segment: segment.clone(),
                list,
                children: 0,
            });
        }
    }

    pub fn end(self) -> (String, String) {
        let whole = stringify(&self.value);
        let rest: Vec<u16> = whole.encode_utf16().skip(self.length).collect();
        let rest = String::from_utf16_lossy(&rest);
        (whole, rest)
    }
}
