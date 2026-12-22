use std::collections::{HashMap, HashSet};
use std::rc::Rc;

use super::types::{self, Implicit};
use super::value::{number_text, Graph, Node, Object, Text, Value};

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Error {
    Yaml(Vec<u16>),
    Depth,
}

type Result<T> = std::result::Result<T, Error>;

const FLOW_IN: u8 = 1;
const FLOW_OUT: u8 = 2;
const BLOCK_IN: u8 = 3;
const BLOCK_OUT: u8 = 4;

const CLIP: u8 = 1;
const STRIP: u8 = 2;
const KEEP: u8 = 3;

const NONE: u32 = u32::MAX;
const TAG_PREFIX: &str = "tag:yaml.org,2002:";

type Tag = Rc<[u16]>;

thread_local! {
    static QUESTION: Tag = Rc::from([0x3F_u16].as_slice());
    static IMPLICIT_TAGS: [Tag; 6] = ["null", "bool", "int", "float", "timestamp", "merge"].map(core_tag);
}

fn core_tag(name: &str) -> Tag {
    TAG_PREFIX
        .encode_utf16()
        .chain(name.encode_utf16())
        .collect::<Vec<_>>()
        .into()
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum Kind {
    Scalar,
    Sequence,
    Mapping,
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum Type {
    Null,
    Bool,
    Int,
    Float,
    Timestamp,
    Merge,
    Binary,
    Str,
    Seq,
    Map,
    Omap,
    Pairs,
    Set,
}

impl Type {
    fn of(tag: &[u16]) -> Option<Type> {
        let tag = String::from_utf16(tag).ok()?;
        let name = tag.strip_prefix(TAG_PREFIX)?;
        Some(match name {
            "null" => Type::Null,
            "bool" => Type::Bool,
            "int" => Type::Int,
            "float" => Type::Float,
            "timestamp" => Type::Timestamp,
            "merge" => Type::Merge,
            "binary" => Type::Binary,
            "str" => Type::Str,
            "seq" => Type::Seq,
            "map" => Type::Map,
            "omap" => Type::Omap,
            "pairs" => Type::Pairs,
            "set" => Type::Set,
            _ => return None,
        })
    }

    fn kind(self) -> Kind {
        match self {
            Type::Seq | Type::Omap | Type::Pairs => Kind::Sequence,
            Type::Map | Type::Set => Kind::Mapping,
            _ => Kind::Scalar,
        }
    }
}

fn is_eol(c: u32) -> bool {
    c == 0x0A || c == 0x0D
}

fn is_white(c: u32) -> bool {
    c == 0x09 || c == 0x20
}

fn is_ws_or_eol(c: u32) -> bool {
    is_white(c) || is_eol(c)
}

fn is_flow_indicator(c: u32) -> bool {
    matches!(c, 0x2C | 0x5B | 0x5D | 0x7B | 0x7D)
}

fn from_hex(c: u32) -> Option<u32> {
    char::from_u32(c)?.to_digit(16)
}

fn escaped_hex_len(c: u32) -> usize {
    match c {
        0x78 => 2,
        0x75 => 4,
        0x55 => 8,
        _ => 0,
    }
}

fn simple_escape(c: u32) -> Option<&'static [u16]> {
    Some(match c {
        0x30 => &[0x00],
        0x61 => &[0x07],
        0x62 => &[0x08],
        0x74 | 0x09 => &[0x09],
        0x6E => &[0x0A],
        0x76 => &[0x0B],
        0x66 => &[0x0C],
        0x72 => &[0x0D],
        0x65 => &[0x1B],
        0x20 => &[0x20],
        0x22 => &[0x22],
        0x2F => &[0x2F],
        0x5C => &[0x5C],
        0x4E => &[0x85],
        0x5F => &[0xA0],
        0x4C => &[0x2028],
        0x50 => &[0x2029],
        _ => return None,
    })
}

fn push_code_point(out: &mut Vec<u16>, c: i32) {
    if c <= 0xFFFF {
        out.push(c as u16);
    } else {
        let c = c as i64 - 0x10000;
        out.push(((c >> 10) + 0xD800) as u16);
        out.push(((c & 0x3FF) + 0xDC00) as u16);
    }
}

fn non_printable(segment: &[u16]) -> bool {
    segment.iter().enumerate().any(|(at, unit)| match *unit {
        0x00..=0x08 | 0x0B | 0x0C | 0x0E..=0x1F | 0x7F..=0x84 | 0x86..=0x9F | 0xFFFE | 0xFFFF => {
            true
        }
        0xD800..=0xDBFF => !matches!(segment.get(at + 1), Some(0xDC00..=0xDFFF)),
        0xDC00..=0xDFFF => at == 0 || !matches!(segment[at - 1], 0xD800..=0xDBFF),
        _ => false,
    })
}

fn tag_handle(handle: &[u16]) -> bool {
    match handle {
        [0x21] | [0x21, 0x21] => true,
        [0x21, middle @ .., 0x21] if !middle.is_empty() => middle
            .iter()
            .all(|unit| *unit == 0x2D || (*unit < 0x80 && (*unit as u8).is_ascii_alphabetic())),
        _ => false,
    }
}

fn tag_uri(tag: &[u16]) -> bool {
    let Some((first, rest)) = tag.split_first() else {
        return false;
    };
    if matches!(*first, 0x2C | 0x5B | 0x5D | 0x7B | 0x7D) {
        return false;
    }
    let mut at = 0;
    while at < rest.len() {
        let unit = rest[at];
        if unit == 0x25 {
            let hex = |unit: Option<&u16>| {
                unit.is_some_and(|u| *u < 0x80 && (*u as u8).is_ascii_hexdigit())
            };
            if hex(rest.get(at + 1)) && hex(rest.get(at + 2)) {
                at += 3;
                continue;
            }
            return false;
        }
        if unit >= 0x80 {
            return false;
        }
        let c = unit as u8;
        if !(c.is_ascii_alphanumeric() || b"-#;/?:@&=+$,_.!~*'()[]".contains(&c)) {
            return false;
        }
        at += 1;
    }
    true
}

const fn wide<const N: usize>(text: &str) -> [u16; N] {
    let bytes = text.as_bytes();
    let mut out = [0u16; N];
    let mut at = 0;
    while at < N {
        out[at] = bytes[at] as u16;
        at += 1;
    }
    out
}

fn units(text: &str) -> Vec<u16> {
    text.encode_utf16().collect()
}

pub struct Loader {
    input: Vec<u16>,
    length: usize,
    position: usize,
    line: usize,
    line_start: usize,
    line_indent: i64,
    total_merge_keys: usize,
    version: Option<Vec<u16>>,
    tag_map: HashMap<Vec<u16>, Vec<u16>>,
    anchor_map: HashMap<Vec<u16>, Value>,
    tag: Option<Tag>,
    question: Tag,
    implicit_tags: [Tag; 6],
    anchor: Option<Vec<u16>>,
    kind: Option<Kind>,
    result: Value,
    scalar: Vec<u16>,
    pub graph: Graph,
    depth: usize,
    max_depth: usize,
}

pub fn load(source: &[u16], graph: Graph, max_depth: usize) -> Result<(Value, Graph)> {
    let mut input = source.to_vec();
    if !input.is_empty() {
        if !matches!(input.last(), Some(0x0A | 0x0D)) {
            input.push(0x0A);
        }
        if input[0] == 0xFEFF {
            input.remove(0);
        }
    }
    let mut loader = Loader {
        length: input.len(),
        input,
        position: 0,
        line: 0,
        line_start: 0,
        line_indent: 0,
        total_merge_keys: 0,
        version: None,
        tag_map: HashMap::new(),
        anchor_map: HashMap::new(),
        tag: None,
        question: QUESTION.with(Clone::clone),
        implicit_tags: IMPLICIT_TAGS.with(Clone::clone),
        anchor: None,
        kind: None,
        result: Value::Null,
        scalar: Vec::new(),
        graph,
        depth: 0,
        max_depth,
    };
    if let Some(at) = loader.input.iter().position(|unit| *unit == 0) {
        loader.position = at;
        return loader.fail("null byte is not allowed in input");
    }
    loader.input.push(0);
    while loader.at(loader.position) == 0x20 {
        loader.line_indent += 1;
        loader.position += 1;
    }
    let mut documents = Vec::new();
    while loader.position + 1 < loader.length {
        documents.push(loader.read_document()?);
    }
    match documents.len() {
        0 => Ok((Value::Undefined, loader.graph)),
        1 => Ok((documents.remove(0), loader.graph)),
        _ => Err(Error::Yaml(units(
            "expected a single document in the stream, but found more",
        ))),
    }
}

fn kind_name(kind: Option<Kind>) -> &'static str {
    match kind {
        Some(Kind::Scalar) => "scalar",
        Some(Kind::Sequence) => "sequence",
        Some(Kind::Mapping) => "mapping",
        None => "null",
    }
}

fn snippet_break(unit: u16) -> bool {
    matches!(unit, 0x00 | 0x0D | 0x0A | 0x85 | 0x2028 | 0x2029)
}

fn snippet(buffer: &[u16], position: usize) -> Option<Vec<u16>> {
    if buffer.is_empty() {
        return None;
    }
    let reach = 37;
    let mut head = "";
    let mut start = position;
    while start > 0
        && buffer
            .get(start - 1)
            .is_some_and(|unit| !snippet_break(*unit))
    {
        start -= 1;
        if position - start >= reach {
            head = " ... ";
            start += 5;
            break;
        }
    }
    let mut tail = "";
    let mut end = position;
    while end < buffer.len() && !snippet_break(buffer[end]) {
        end += 1;
        if end - position >= reach {
            tail = " ... ";
            end -= 5;
            break;
        }
    }
    let from = start.min(buffer.len());
    let mut text = units(&format!("    {head}"));
    text.extend_from_slice(&buffer[from..end.clamp(from, buffer.len())]);
    text.extend(units(&format!(
        "{tail}\n{}^",
        " ".repeat(4 + position - start + head.len())
    )));
    Some(text)
}

impl Loader {
    fn at(&self, position: usize) -> u32 {
        self.input.get(position).map_or(NONE, |unit| *unit as u32)
    }

    fn ch(&self) -> u32 {
        self.at(self.position)
    }

    fn advance(&mut self) -> u32 {
        self.position += 1;
        self.ch()
    }

    fn fail<T>(&self, message: &str) -> Result<T> {
        self.fail_with(&[message.encode_utf16().collect()])
    }

    fn fail_with<T>(&self, parts: &[Vec<u16>]) -> Result<T> {
        let column = self.position as i64 - self.line_start as i64 + 1;
        let mut text = parts.concat();
        text.extend(units(&format!(
            " at line {}, column {column}",
            self.line + 1
        )));
        if let Some(snippet) = snippet(&self.input, self.position) {
            text.extend(units(":\n"));
            text.extend(snippet);
        }
        Err(Error::Yaml(text))
    }

    fn capture(&mut self, start: usize, end: usize, check_json: bool) -> Result<()> {
        if start < end {
            let segment = &self.input[start..end];
            if check_json {
                if segment.iter().any(|unit| *unit != 0x09 && *unit < 0x20) {
                    return self.fail("expected valid JSON character");
                }
            } else if non_printable(segment) {
                return self.fail("the stream contains non-printable characters");
            }
            self.scalar.extend_from_slice(&self.input[start..end]);
        }
        Ok(())
    }

    fn charge_merge(&mut self) -> Result<()> {
        self.total_merge_keys += 1;
        if self.total_merge_keys > 10_000 {
            return self.fail("merge keys exceeded maxTotalMergeKeys (10000)");
        }
        Ok(())
    }

    fn is_object(&self, value: &Value) -> bool {
        matches!(value, Value::Node(_))
    }

    fn merge(
        &mut self,
        destination: usize,
        source: &Value,
        overridable: &mut HashSet<Text>,
    ) -> Result<()> {
        if !self.is_object(source) {
            return self.fail("cannot merge mappings; the provided source object is unacceptable");
        }
        self.charge_merge()?;
        for (key, value) in self.graph.entries(source) {
            self.charge_merge()?;
            let Node::Object(target) = &mut self.graph.nodes[destination] else {
                continue;
            };
            if !target.has(&key) {
                target.set(key.clone(), value);
                if key.plain() != Some(&wide::<9>("__proto__")[..]) {
                    overridable.insert(key);
                }
            }
        }
        Ok(())
    }

    fn string_of(&self, value: &Value) -> Text {
        match value {
            Value::Undefined => Text::ascii("undefined"),
            Value::Null => Text::ascii("null"),
            Value::Bool(true) => Text::ascii("true"),
            Value::Bool(false) => Text::ascii("false"),
            Value::Number(number) => Text::ascii(&number_text(*number)),
            Value::String(text) => text.clone(),
            Value::Node(_) => match self.graph.node(value) {
                Some(Node::Object(_)) => Text::ascii("[object Object]"),
                Some(Node::Date(ms)) => Text::date(*ms),
                Some(Node::Binary(bytes)) => Text::units(&units(&String::from_utf8_lossy(bytes))),
                Some(Node::Array(items)) => {
                    let mut text = Text::default();
                    for (index, item) in items.iter().enumerate() {
                        if index > 0 {
                            text.push_units(&[0x2C]);
                        }
                        if !matches!(item, Value::Null | Value::Undefined) {
                            text.push_text(&self.string_of(item));
                        }
                    }
                    text
                }
                None => Text::default(),
            },
        }
    }

    fn key_text(&self, key: &Value) -> Result<Text> {
        if let Some(Node::Array(items)) = self.graph.node(key) {
            let mut text = Text::default();
            for (index, item) in items.iter().enumerate() {
                if index > 0 {
                    text.push_units(&[0x2C]);
                }
                match self.graph.node(item) {
                    Some(Node::Array(_)) => {
                        return self.fail("nested arrays are not supported inside keys")
                    }
                    Some(Node::Object(_)) => text.push_units(&units("[object Object]")),
                    _ if matches!(item, Value::Null | Value::Undefined) => {}
                    _ => text.push_text(&self.string_of(item)),
                }
            }
            return Ok(text);
        }
        Ok(self.string_of(key))
    }

    #[allow(clippy::too_many_arguments)]
    fn store_pair(
        &mut self,
        result: Option<usize>,
        overridable: &mut HashSet<Text>,
        key_tag: &Option<Tag>,
        key: &Value,
        value: Value,
        start: Option<(usize, usize)>,
    ) -> Result<usize> {
        let key = self.key_text(key)?;
        let target = match result {
            Some(id) => id,
            None => match self.graph.add(Node::Object(Object::default())) {
                Value::Node(id) => id,
                _ => unreachable!(),
            },
        };
        if key_tag.as_deref() == Some(&wide::<23>("tag:yaml.org,2002:merge")[..]) {
            let items = match self.graph.node(&value) {
                Some(Node::Array(items)) => Some(items.clone()),
                _ => None,
            };
            match items {
                Some(items) => {
                    if items.len() > 100 {
                        return self.fail("abnormal merge sequence size");
                    }
                    for item in items {
                        self.merge(target, &item, overridable)?;
                    }
                }
                None => self.merge(target, &value, overridable)?,
            }
        } else {
            let Node::Object(object) = &self.graph.nodes[target] else {
                unreachable!()
            };
            if (overridable.is_empty() || !overridable.contains(&key)) && object.has(&key) {
                if let Some((line, position)) = start {
                    if line != 0 {
                        self.line = line;
                    }
                    if position != 0 {
                        self.position = position;
                    }
                }
                return self.fail("duplicated mapping key");
            }
            if !overridable.is_empty() {
                overridable.remove(&key);
            }
            if let Node::Object(object) = &mut self.graph.nodes[target] {
                object.set(key, value);
            }
        }
        Ok(target)
    }

    fn read_line_break(&mut self) -> Result<()> {
        match self.ch() {
            0x0A => self.position += 1,
            0x0D => {
                self.position += 1;
                if self.ch() == 0x0A {
                    self.position += 1;
                }
            }
            _ => return self.fail("a line break is expected"),
        }
        self.line += 1;
        self.line_start = self.position;
        Ok(())
    }

    fn skip_space(&mut self, allow_comments: bool) -> Result<usize> {
        let mut breaks = 0;
        let mut ch = self.ch();
        while ch != 0 {
            while is_white(ch) {
                ch = self.advance();
            }
            if allow_comments && ch == 0x23 {
                loop {
                    ch = self.advance();
                    if ch == 0x0A || ch == 0x0D || ch == 0 {
                        break;
                    }
                }
            }
            if is_eol(ch) {
                self.read_line_break()?;
                ch = self.ch();
                breaks += 1;
                self.line_indent = 0;
                while ch == 0x20 {
                    self.line_indent += 1;
                    ch = self.advance();
                }
            } else {
                break;
            }
        }
        Ok(breaks)
    }

    fn document_separator(&self) -> bool {
        let at = self.position;
        let ch = self.at(at);
        if (ch == 0x2D || ch == 0x2E) && ch == self.at(at + 1) && ch == self.at(at + 2) {
            let next = self.at(at + 3);
            return next == 0 || is_ws_or_eol(next);
        }
        false
    }

    fn write_folded(&mut self, count: usize) {
        if count == 1 {
            self.scalar.push(0x20);
        } else if count > 1 {
            self.scalar.extend(std::iter::repeat_n(0x0A, count - 1));
        }
    }

    fn set_scalar(&mut self) {
        self.result = Value::String(Text::units(&self.scalar));
    }

    fn read_plain(&mut self, node_indent: i64, within_flow: bool) -> Result<bool> {
        let saved_kind = self.kind;
        let saved_result = self.result.clone();
        let mut ch = self.ch();
        if is_ws_or_eol(ch)
            || is_flow_indicator(ch)
            || matches!(
                ch,
                0x23 | 0x26 | 0x2A | 0x21 | 0x7C | 0x3E | 0x27 | 0x22 | 0x25 | 0x40 | 0x60
            )
        {
            return Ok(false);
        }
        if ch == 0x3F || ch == 0x2D {
            let following = self.at(self.position + 1);
            if is_ws_or_eol(following) || (within_flow && is_flow_indicator(following)) {
                return Ok(false);
            }
        }
        self.kind = Some(Kind::Scalar);
        self.scalar.clear();
        let mut capture_start = self.position;
        let mut capture_end = self.position;
        let mut pending = false;
        let mut saved_line = self.line;
        while ch != 0 {
            if ch == 0x3A {
                let following = self.at(self.position + 1);
                if is_ws_or_eol(following) || (within_flow && is_flow_indicator(following)) {
                    break;
                }
            } else if ch == 0x23 {
                let preceding = if self.position == 0 {
                    NONE
                } else {
                    self.at(self.position - 1)
                };
                if is_ws_or_eol(preceding) {
                    break;
                }
            } else if (self.position == self.line_start && self.document_separator())
                || (within_flow && is_flow_indicator(ch))
            {
                break;
            } else if is_eol(ch) {
                saved_line = self.line;
                let saved_start = self.line_start;
                let saved_indent = self.line_indent;
                self.skip_space(false)?;
                if self.line_indent >= node_indent {
                    pending = true;
                    ch = self.ch();
                    continue;
                }
                self.position = capture_end;
                self.line = saved_line;
                self.line_start = saved_start;
                self.line_indent = saved_indent;
                break;
            }
            if pending {
                self.capture(capture_start, capture_end, false)?;
                let lines = self.line - saved_line;
                self.write_folded(lines);
                capture_start = self.position;
                capture_end = self.position;
                pending = false;
            }
            if !is_white(ch) {
                capture_end = self.position + 1;
            }
            ch = self.advance();
        }
        self.capture(capture_start, capture_end, false)?;
        if !self.scalar.is_empty() {
            self.set_scalar();
            return Ok(true);
        }
        self.kind = saved_kind;
        self.result = saved_result;
        Ok(false)
    }

    fn read_single_quoted(&mut self) -> Result<bool> {
        if self.ch() != 0x27 {
            return Ok(false);
        }
        self.kind = Some(Kind::Scalar);
        self.scalar.clear();
        self.position += 1;
        let mut capture_start = self.position;
        let mut capture_end = self.position;
        loop {
            let ch = self.ch();
            if ch == 0 {
                break;
            }
            if ch == 0x27 {
                self.capture(capture_start, self.position, true)?;
                let next = self.advance();
                if next == 0x27 {
                    capture_start = self.position;
                    self.position += 1;
                    capture_end = self.position;
                } else {
                    self.set_scalar();
                    return Ok(true);
                }
            } else if is_eol(ch) {
                self.capture(capture_start, capture_end, true)?;
                let lines = self.skip_space(false)?;
                self.write_folded(lines);
                capture_start = self.position;
                capture_end = self.position;
            } else if self.position == self.line_start && self.document_separator() {
                return self.fail("unexpected end of the document within a single quoted scalar");
            } else {
                self.position += 1;
                capture_end = self.position;
            }
        }
        self.fail("unexpected end of the stream within a single quoted scalar")
    }

    fn read_double_quoted(&mut self) -> Result<bool> {
        if self.ch() != 0x22 {
            return Ok(false);
        }
        self.kind = Some(Kind::Scalar);
        self.scalar.clear();
        self.position += 1;
        let mut capture_start = self.position;
        let mut capture_end = self.position;
        loop {
            let mut ch = self.ch();
            if ch == 0 {
                break;
            }
            if ch == 0x22 {
                self.capture(capture_start, self.position, true)?;
                self.position += 1;
                self.set_scalar();
                return Ok(true);
            } else if ch == 0x5C {
                self.capture(capture_start, self.position, true)?;
                ch = self.advance();
                if is_eol(ch) {
                    self.skip_space(false)?;
                } else if let Some(escaped) = (ch < 256).then(|| simple_escape(ch)).flatten() {
                    self.scalar.extend_from_slice(escaped);
                    self.position += 1;
                } else {
                    let length = escaped_hex_len(ch);
                    if length == 0 {
                        return self.fail("unknown escape sequence");
                    }
                    let mut value: i32 = 0;
                    for _ in 0..length {
                        ch = self.advance();
                        match from_hex(ch) {
                            Some(digit) => value = value.wrapping_shl(4) | digit as i32,
                            None => return self.fail("expected hexadecimal character"),
                        }
                    }
                    push_code_point(&mut self.scalar, value);
                    self.position += 1;
                }
                capture_start = self.position;
                capture_end = self.position;
            } else if is_eol(ch) {
                self.capture(capture_start, capture_end, true)?;
                let lines = self.skip_space(false)?;
                self.write_folded(lines);
                capture_start = self.position;
                capture_end = self.position;
            } else if self.position == self.line_start && self.document_separator() {
                return self.fail("unexpected end of the document within a double quoted scalar");
            } else {
                self.position += 1;
                capture_end = self.position;
            }
        }
        self.fail("unexpected end of the stream within a double quoted scalar")
    }

    fn read_flow_collection(&mut self, node_indent: i64) -> Result<bool> {
        let saved_tag = self.tag.clone();
        let saved_anchor = self.anchor.clone();
        let ch = self.ch();
        let (terminator, is_mapping) = match ch {
            0x5B => (0x5D, false),
            0x7B => (0x7D, true),
            _ => return Ok(false),
        };
        let result = self.graph.add(if is_mapping {
            Node::Object(Object::default())
        } else {
            Node::Array(Vec::new())
        });
        let Value::Node(id) = result else {
            unreachable!()
        };
        if let Some(anchor) = self.anchor.clone() {
            self.anchor_map.insert(anchor, result.clone());
        }
        let mut overridable = HashSet::new();
        let mut read_next = true;
        let mut ch = self.advance();
        while ch != 0 {
            self.skip_space(true)?;
            ch = self.ch();
            if ch == terminator {
                self.position += 1;
                self.tag = saved_tag;
                self.anchor = saved_anchor;
                self.kind = Some(if is_mapping {
                    Kind::Mapping
                } else {
                    Kind::Sequence
                });
                self.result = result;
                return Ok(true);
            } else if !read_next {
                return self.fail("missed comma between flow collection entries");
            }
            let mut is_pair = false;
            let mut is_explicit = false;
            if ch == 0x3F && is_ws_or_eol(self.at(self.position + 1)) {
                is_pair = true;
                is_explicit = true;
                self.position += 1;
                self.skip_space(true)?;
            }
            let line = self.line;
            self.compose(node_indent, FLOW_IN, false, true)?;
            let key_tag = self.tag.clone();
            let key = self.result.clone();
            self.skip_space(true)?;
            ch = self.ch();
            let mut value = Value::Null;
            if (is_explicit || self.line == line) && ch == 0x3A {
                is_pair = true;
                self.advance();
                self.skip_space(true)?;
                self.compose(node_indent, FLOW_IN, false, true)?;
                value = self.result.clone();
            }
            if is_mapping {
                self.store_pair(Some(id), &mut overridable, &key_tag, &key, value, None)?;
            } else if is_pair {
                let pair = self.store_pair(None, &mut overridable, &key_tag, &key, value, None)?;
                if let Node::Array(items) = &mut self.graph.nodes[id] {
                    items.push(Value::Node(pair));
                }
            } else if let Node::Array(items) = &mut self.graph.nodes[id] {
                items.push(key);
            }
            self.skip_space(true)?;
            ch = self.ch();
            if ch == 0x2C {
                read_next = true;
                ch = self.advance();
            } else {
                read_next = false;
            }
        }
        self.fail("unexpected end of the stream within a flow collection")
    }

    fn read_block_scalar(&mut self, node_indent: i64) -> Result<bool> {
        let mut ch = self.ch();
        let folding = match ch {
            0x7C => false,
            0x3E => true,
            _ => return Ok(false),
        };
        let mut chomping = CLIP;
        let mut did_read = false;
        let mut detected = false;
        let mut text_indent = node_indent;
        let mut empty_lines = 0usize;
        let mut more_indented = false;
        self.kind = Some(Kind::Scalar);
        self.scalar.clear();
        while ch != 0 {
            ch = self.advance();
            if ch == 0x2B || ch == 0x2D {
                if chomping == CLIP {
                    chomping = if ch == 0x2B { KEEP } else { STRIP };
                } else {
                    return self.fail("repeat of a chomping mode identifier");
                }
            } else if (0x30..=0x39).contains(&ch) {
                let value = (ch - 0x30) as i64;
                if value == 0 {
                    return self.fail(
                        "bad explicit indentation width of a block scalar; it cannot be less than one",
                    );
                } else if !detected {
                    text_indent = node_indent + value - 1;
                    detected = true;
                } else {
                    return self.fail("repeat of an indentation width identifier");
                }
            } else {
                break;
            }
        }
        if is_white(ch) {
            loop {
                ch = self.advance();
                if !is_white(ch) {
                    break;
                }
            }
            if ch == 0x23 {
                loop {
                    ch = self.advance();
                    if is_eol(ch) || ch == 0 {
                        break;
                    }
                }
            }
        }
        while ch != 0 {
            self.read_line_break()?;
            self.line_indent = 0;
            ch = self.ch();
            while (!detected || self.line_indent < text_indent) && ch == 0x20 {
                self.line_indent += 1;
                ch = self.advance();
            }
            if !detected && self.line_indent > text_indent {
                text_indent = self.line_indent;
            }
            if is_eol(ch) {
                empty_lines += 1;
                continue;
            }
            if self.line_indent < text_indent {
                if chomping == KEEP {
                    let count = if did_read {
                        1 + empty_lines
                    } else {
                        empty_lines
                    };
                    self.scalar.extend(std::iter::repeat_n(0x0A, count));
                } else if chomping == CLIP && did_read {
                    self.scalar.push(0x0A);
                }
                break;
            }
            if folding {
                if is_white(ch) {
                    more_indented = true;
                    let count = if did_read {
                        1 + empty_lines
                    } else {
                        empty_lines
                    };
                    self.scalar.extend(std::iter::repeat_n(0x0A, count));
                } else if more_indented {
                    more_indented = false;
                    self.scalar
                        .extend(std::iter::repeat_n(0x0A, empty_lines + 1));
                } else if empty_lines == 0 {
                    if did_read {
                        self.scalar.push(0x20);
                    }
                } else {
                    self.scalar.extend(std::iter::repeat_n(0x0A, empty_lines));
                }
            } else {
                let count = if did_read {
                    1 + empty_lines
                } else {
                    empty_lines
                };
                self.scalar.extend(std::iter::repeat_n(0x0A, count));
            }
            did_read = true;
            detected = true;
            empty_lines = 0;
            let capture_start = self.position;
            while !is_eol(ch) && ch != 0 {
                ch = self.advance();
            }
            self.capture(capture_start, self.position, false)?;
        }
        self.set_scalar();
        Ok(true)
    }

    fn read_block_sequence(&mut self, node_indent: i64) -> Result<bool> {
        let saved_tag = self.tag.clone();
        let saved_anchor = self.anchor.clone();
        let mut id = None;
        if let Some(anchor) = self.anchor.clone() {
            let result = self.graph.add(Node::Array(Vec::new()));
            id = Some(self.graph.nodes.len() - 1);
            self.anchor_map.insert(anchor, result);
        }
        let mut detected = false;
        let mut ch = self.ch();
        while ch != 0 {
            if ch != 0x2D || !is_ws_or_eol(self.at(self.position + 1)) {
                break;
            }
            detected = true;
            let id = *id.get_or_insert_with(|| {
                self.graph.nodes.push(Node::Array(Vec::new()));
                self.graph.nodes.len() - 1
            });
            self.position += 1;
            if self.skip_space(true)? > 0 && self.line_indent <= node_indent {
                if let Node::Array(items) = &mut self.graph.nodes[id] {
                    items.push(Value::Null);
                }
                ch = self.ch();
                continue;
            }
            let line = self.line;
            self.compose(node_indent, BLOCK_IN, false, true)?;
            let item = self.result.clone();
            if let Node::Array(items) = &mut self.graph.nodes[id] {
                items.push(item);
            }
            self.skip_space(true)?;
            ch = self.ch();
            if (self.line == line || self.line_indent > node_indent) && ch != 0 {
                return self.fail("bad indentation of a sequence entry");
            } else if self.line_indent < node_indent {
                break;
            }
        }
        if detected {
            self.tag = saved_tag;
            self.anchor = saved_anchor;
            self.kind = Some(Kind::Sequence);
            self.result = Value::Node(id.unwrap_or_default());
            return Ok(true);
        }
        Ok(false)
    }

    fn read_block_mapping(&mut self, node_indent: i64, flow_indent: i64) -> Result<bool> {
        let saved_tag = self.tag.clone();
        let saved_anchor = self.anchor.clone();
        let mut id = None;
        if let Some(anchor) = self.anchor.clone() {
            let result = self.graph.add(Node::Object(Object::default()));
            id = Some(self.graph.nodes.len() - 1);
            self.anchor_map.insert(anchor, result);
        }
        let mut overridable = HashSet::new();
        let mut key_tag: Option<Tag> = None;
        let mut key = Value::Null;
        let mut value = Value::Null;
        let mut explicit = false;
        let mut detected = false;
        let mut allow_compact;
        let mut ch = self.ch();
        while ch != 0 {
            let following = self.at(self.position + 1);
            let line = self.line;
            let position = self.position;
            if (ch == 0x3F || ch == 0x3A) && is_ws_or_eol(following) {
                if ch == 0x3F {
                    if explicit {
                        id = Some(self.store_pair(
                            id,
                            &mut overridable,
                            &key_tag,
                            &key,
                            Value::Null,
                            None,
                        )?);
                        key_tag = None;
                        key = Value::Null;
                        value = Value::Null;
                    }
                    detected = true;
                    explicit = true;
                    allow_compact = true;
                } else if explicit {
                    explicit = false;
                    allow_compact = true;
                } else {
                    return self.fail(
                        "incomplete explicit mapping pair; a key node is missed; or followed by a non-tabulated empty line",
                    );
                }
                self.position += 1;
                ch = following;
            } else if self.compose(flow_indent, FLOW_OUT, false, true)? {
                if self.line == line {
                    ch = self.ch();
                    while is_white(ch) {
                        ch = self.advance();
                    }
                    if ch == 0x3A {
                        ch = self.advance();
                        if !is_ws_or_eol(ch) {
                            return self.fail(
                                "a whitespace character is expected after the key-value separator within a block mapping",
                            );
                        }
                        if explicit {
                            id = Some(self.store_pair(
                                id,
                                &mut overridable,
                                &key_tag,
                                &key,
                                Value::Null,
                                None,
                            )?);
                            value = Value::Null;
                        }
                        detected = true;
                        explicit = false;
                        allow_compact = false;
                        key_tag = self.tag.clone();
                        key = self.result.clone();
                    } else if detected {
                        return self
                            .fail("can not read an implicit mapping pair; a colon is missed");
                    } else {
                        self.tag = saved_tag;
                        self.anchor = saved_anchor;
                        return Ok(true);
                    }
                } else if detected {
                    return self.fail("can not read a block mapping entry; a multiline key may not be an implicit key");
                } else {
                    self.tag = saved_tag;
                    self.anchor = saved_anchor;
                    return Ok(true);
                }
            } else {
                break;
            }
            if self.line == line || self.line_indent > node_indent {
                if self.compose(node_indent, BLOCK_OUT, true, allow_compact)? {
                    if explicit {
                        key = self.result.clone();
                    } else {
                        value = self.result.clone();
                    }
                }
                if !explicit {
                    id = Some(self.store_pair(
                        id,
                        &mut overridable,
                        &key_tag,
                        &key,
                        std::mem::replace(&mut value, Value::Null),
                        Some((line, position)),
                    )?);
                    key_tag = None;
                    key = Value::Null;
                }
                self.skip_space(true)?;
                ch = self.ch();
            }
            if self.line_indent > node_indent && ch != 0 {
                return self.fail("bad indentation of a mapping entry");
            } else if self.line_indent < node_indent {
                break;
            }
        }
        if explicit {
            id = Some(self.store_pair(id, &mut overridable, &key_tag, &key, Value::Null, None)?);
        }
        if detected {
            self.tag = saved_tag;
            self.anchor = saved_anchor;
            self.kind = Some(Kind::Mapping);
            self.result = match id {
                Some(id) => Value::Node(id),
                None => self.graph.add(Node::Object(Object::default())),
            };
        }
        let _ = value;
        Ok(detected)
    }

    fn read_tag(&mut self) -> Result<bool> {
        let mut ch = self.ch();
        if ch != 0x21 {
            return Ok(false);
        }
        if self.tag.is_some() {
            return self.fail("duplication of a tag property");
        }
        ch = self.advance();
        let mut verbatim = false;
        let mut named = false;
        let mut handle: Vec<u16> = vec![0x21];
        if ch == 0x3C {
            verbatim = true;
            ch = self.advance();
        } else if ch == 0x21 {
            named = true;
            handle = vec![0x21, 0x21];
            ch = self.advance();
        }
        let mut start = self.position;
        let name: Vec<u16>;
        if verbatim {
            loop {
                ch = self.advance();
                if ch == 0 || ch == 0x3E {
                    break;
                }
            }
            if self.position < self.length {
                name = self.input[start..self.position].to_vec();
                self.advance();
            } else {
                return self.fail("unexpected end of the stream within a verbatim tag");
            }
        } else {
            while ch != 0 && !is_ws_or_eol(ch) {
                if ch == 0x21 {
                    if !named {
                        handle = self.input[start - 1..self.position + 1].to_vec();
                        if !tag_handle(&handle) {
                            return self.fail("named tag handle cannot contain such characters");
                        }
                        named = true;
                        start = self.position + 1;
                    } else {
                        return self.fail("tag suffix cannot contain exclamation marks");
                    }
                }
                ch = self.advance();
            }
            name = self.input[start..self.position].to_vec();
            if name
                .iter()
                .any(|unit| matches!(*unit, 0x2C | 0x5B | 0x5D | 0x7B | 0x7D))
            {
                return self.fail("tag suffix cannot contain flow indicator characters");
            }
        }
        if !name.is_empty() && !tag_uri(&name) {
            return self.fail_with(&[units("tag name cannot contain such characters: "), name]);
        }
        if verbatim {
            self.tag = Some(name.into());
        } else if let Some(prefix) = self.tag_map.get(&handle) {
            let mut tag = prefix.clone();
            tag.extend_from_slice(&name);
            self.tag = Some(tag.into());
        } else if handle == [0x21] {
            let mut tag = vec![0x21];
            tag.extend_from_slice(&name);
            self.tag = Some(tag.into());
        } else if handle == [0x21, 0x21] {
            let mut tag = units(TAG_PREFIX);
            tag.extend_from_slice(&name);
            self.tag = Some(tag.into());
        } else {
            return self.fail_with(&[units("undeclared tag handle \""), handle, units("\"")]);
        }
        Ok(true)
    }

    fn read_anchor(&mut self) -> Result<bool> {
        let mut ch = self.ch();
        if ch != 0x26 {
            return Ok(false);
        }
        if self.anchor.is_some() {
            return self.fail("duplication of an anchor property");
        }
        ch = self.advance();
        let start = self.position;
        while ch != 0 && !is_ws_or_eol(ch) && !is_flow_indicator(ch) {
            ch = self.advance();
        }
        if self.position == start {
            return self.fail("name of an anchor node must contain at least one character");
        }
        self.anchor = Some(self.input[start..self.position].to_vec());
        Ok(true)
    }

    fn read_alias(&mut self) -> Result<bool> {
        let mut ch = self.ch();
        if ch != 0x2A {
            return Ok(false);
        }
        ch = self.advance();
        let start = self.position;
        while ch != 0 && !is_ws_or_eol(ch) && !is_flow_indicator(ch) {
            ch = self.advance();
        }
        if self.position == start {
            return self.fail("name of an alias node must contain at least one character");
        }
        let alias = self.input[start..self.position].to_vec();
        let Some(value) = self.anchor_map.get(&alias).cloned() else {
            return self.fail_with(&[units("unidentified alias \""), alias, units("\"")]);
        };
        self.result = value;
        self.skip_space(true)?;
        Ok(true)
    }

    fn indent_status(&self, parent: i64) -> i8 {
        match self.line_indent.cmp(&parent) {
            std::cmp::Ordering::Greater => 1,
            std::cmp::Ordering::Equal => 0,
            std::cmp::Ordering::Less => -1,
        }
    }

    fn compose(
        &mut self,
        parent_indent: i64,
        context: u8,
        allow_to_seek: bool,
        allow_compact: bool,
    ) -> Result<bool> {
        if self.depth >= self.max_depth {
            return Err(Error::Depth);
        }
        self.depth += 1;
        let composed = self.compose_node(parent_indent, context, allow_to_seek, allow_compact);
        self.depth -= 1;
        composed
    }

    fn compose_node(
        &mut self,
        parent_indent: i64,
        context: u8,
        allow_to_seek: bool,
        allow_compact: bool,
    ) -> Result<bool> {
        self.tag = None;
        self.anchor = None;
        self.kind = None;
        self.result = Value::Null;
        let allow_block_styles = context == BLOCK_OUT || context == BLOCK_IN;
        let allow_block_scalars = allow_block_styles;
        let mut allow_block_collections = allow_block_styles;
        let mut indent_status: i8 = 1;
        let mut at_new_line = false;
        let mut has_content = false;
        if allow_to_seek && self.skip_space(true)? > 0 {
            at_new_line = true;
            indent_status = self.indent_status(parent_indent);
        }
        if indent_status == 1 {
            while self.read_tag()? || self.read_anchor()? {
                if self.skip_space(true)? > 0 {
                    at_new_line = true;
                    allow_block_collections = allow_block_styles;
                    indent_status = self.indent_status(parent_indent);
                } else {
                    allow_block_collections = false;
                }
            }
        }
        if allow_block_collections {
            allow_block_collections = at_new_line || allow_compact;
        }
        if indent_status == 1 || context == BLOCK_OUT {
            let flow_indent = if context == FLOW_IN || context == FLOW_OUT {
                parent_indent
            } else {
                parent_indent + 1
            };
            let block_indent = (self.position - self.line_start) as i64;
            if indent_status == 1 {
                if (allow_block_collections
                    && (self.read_block_sequence(block_indent)?
                        || self.read_block_mapping(block_indent, flow_indent)?))
                    || self.read_flow_collection(flow_indent)?
                {
                    has_content = true;
                } else {
                    if (allow_block_scalars && self.read_block_scalar(flow_indent)?)
                        || self.read_single_quoted()?
                        || self.read_double_quoted()?
                    {
                        has_content = true;
                    } else if self.read_alias()? {
                        has_content = true;
                        if self.tag.is_some() || self.anchor.is_some() {
                            return self.fail("alias node should not have any properties");
                        }
                    } else if self.read_plain(flow_indent, context == FLOW_IN)? {
                        has_content = true;
                        if self.tag.is_none() {
                            self.tag = Some(self.question.clone());
                        }
                    }
                    if let Some(anchor) = self.anchor.clone() {
                        self.anchor_map.insert(anchor, self.result.clone());
                    }
                }
            } else if indent_status == 0 {
                has_content = allow_block_collections && self.read_block_sequence(block_indent)?;
            }
        }
        match self.tag.as_deref() {
            None | Some([0x21]) => {}
            Some([0x3F]) => self.resolve_implicit()?,
            Some(_) => {
                let tag = self.tag.clone().unwrap_or_default();
                self.resolve_explicit(&tag)?;
            }
        }
        Ok(self.tag.is_some() || self.anchor.is_some() || has_content)
    }

    fn resolve_implicit(&mut self) -> Result<()> {
        if !matches!(self.result, Value::Null) && self.kind != Some(Kind::Scalar) {
            return self.fail_with(&[
                units("unacceptable node kind for !<?> tag; it should be \"scalar\", not \""),
                units(kind_name(self.kind)),
                units("\""),
            ]);
        }
        let found = match &self.result {
            Value::String(text) => text.plain().and_then(types::implicit),
            _ => None,
        };
        let Some(found) = found else {
            return Ok(());
        };
        let (value, tag) = match found {
            Implicit::Null => (Value::Null, 0),
            Implicit::Bool(value) => (Value::Bool(value), 1),
            Implicit::Int(number) => (Value::Number(number), 2),
            Implicit::Float(number) => (Value::Number(number), 3),
            Implicit::Timestamp(ms) => (self.graph.add(Node::Date(ms)), 4),
            Implicit::Merge => (self.result.clone(), 5),
        };
        self.result = value;
        self.tag = Some(self.implicit_tags[tag].clone());
        if let Some(anchor) = self.anchor.clone() {
            self.anchor_map.insert(anchor, self.result.clone());
        }
        Ok(())
    }

    fn resolve_explicit(&mut self, tag: &[u16]) -> Result<()> {
        let Some(kind) =
            Type::of(tag).filter(|found| self.kind.is_none_or(|current| current == found.kind()))
        else {
            return self.fail_with(&[units("unknown tag !<"), tag.to_vec(), units(">")]);
        };
        if !matches!(self.result, Value::Null) && self.kind != Some(kind.kind()) {
            return self.fail_with(&[
                units("unacceptable node kind for !<"),
                tag.to_vec(),
                units("> tag; it should be \""),
                units(kind_name(Some(kind.kind()))),
                units("\", not \""),
                units(kind_name(self.kind)),
                units("\""),
            ]);
        }
        let Some(value) = self.construct(kind)? else {
            return self.fail_with(&[
                units("cannot resolve a node with !<"),
                tag.to_vec(),
                units("> explicit tag"),
            ]);
        };
        self.result = value;
        if let Some(anchor) = self.anchor.clone() {
            self.anchor_map.insert(anchor, self.result.clone());
        }
        Ok(())
    }

    fn construct(&mut self, kind: Type) -> Result<Option<Value>> {
        let result = self.result.clone();
        let text = match &result {
            Value::String(text) => text.plain().map(String::from_utf16_lossy),
            _ => None,
        };
        let scalar = || -> Option<Vec<u16>> {
            match &result {
                Value::String(text) => text.plain().map(<[u16]>::to_vec),
                _ => None,
            }
        };
        let ascii = scalar()
            .filter(|data| data.iter().all(|unit| *unit < 0x80))
            .map(|data| {
                data.iter()
                    .map(|unit| *unit as u8 as char)
                    .collect::<String>()
            });
        Ok(match kind {
            Type::Str => Some(match result {
                Value::Null => Value::String(Text::default()),
                other => other,
            }),
            Type::Seq => Some(match result {
                Value::Null => self.graph.add(Node::Array(Vec::new())),
                other => other,
            }),
            Type::Map => Some(match result {
                Value::Null => self.graph.add(Node::Object(Object::default())),
                other => other,
            }),
            Type::Null => match (&result, ascii.as_deref()) {
                (Value::Null, _) => Some(Value::Null),
                (_, Some(text)) if types::is_null(text) => Some(Value::Null),
                _ => None,
            },
            Type::Bool => ascii.as_deref().and_then(types::boolean).map(Value::Bool),
            Type::Int => ascii
                .as_deref()
                .filter(|text| types::is_int(text))
                .map(|text| Value::Number(types::int(text))),
            Type::Float => ascii
                .as_deref()
                .filter(|text| types::is_float(text))
                .map(|text| Value::Number(types::float(text))),
            Type::Timestamp => match ascii.as_deref().and_then(types::timestamp) {
                Some(ms) => Some(self.graph.add(Node::Date(ms))),
                None => None,
            },
            Type::Merge => match (&result, text.as_deref()) {
                (Value::Null, _) => Some(Value::Null),
                (_, Some("<<")) => Some(result.clone()),
                _ => None,
            },
            Type::Binary => match scalar() {
                Some(data) if types::is_binary(&data) => {
                    Some(self.graph.add(Node::Binary(types::binary(&data))))
                }
                _ => None,
            },
            Type::Omap => match &result {
                Value::Null => Some(self.graph.add(Node::Array(Vec::new()))),
                _ => self.omap(&result).then_some(result.clone()),
            },
            Type::Pairs => match &result {
                Value::Null => Some(self.graph.add(Node::Array(Vec::new()))),
                _ => self.pairs(&result),
            },
            Type::Set => match &result {
                Value::Null => Some(self.graph.add(Node::Object(Object::default()))),
                _ => self.set(&result).then_some(result.clone()),
            },
        })
    }

    fn single_pairs(&self, value: &Value) -> Option<Vec<(Text, Value)>> {
        let Some(Node::Array(items)) = self.graph.node(value) else {
            return None;
        };
        let mut found = Vec::new();
        for item in items {
            let Some(Node::Object(object)) = self.graph.node(item) else {
                return None;
            };
            if object.len() != 1 {
                return None;
            }
            found.push(object.entries().remove(0));
        }
        Some(found)
    }

    fn omap(&self, value: &Value) -> bool {
        let Some(pairs) = self.single_pairs(value) else {
            return false;
        };
        let mut seen = HashSet::new();
        pairs.into_iter().all(|(key, _)| seen.insert(key))
    }

    fn pairs(&mut self, value: &Value) -> Option<Value> {
        let pairs = self.single_pairs(value)?;
        let mut items = Vec::new();
        for (key, item) in pairs {
            items.push(self.graph.add(Node::Array(vec![Value::String(key), item])));
        }
        Some(self.graph.add(Node::Array(items)))
    }

    fn set(&self, value: &Value) -> bool {
        match self.graph.node(value) {
            Some(Node::Object(object)) => object
                .entries()
                .iter()
                .all(|(_, item)| matches!(item, Value::Null)),
            _ => true,
        }
    }

    fn read_document(&mut self) -> Result<Value> {
        self.version = None;
        self.tag_map.clear();
        self.anchor_map.clear();
        let mut has_directives = false;
        while self.ch() != 0 {
            self.skip_space(true)?;
            let mut ch = self.ch();
            if self.line_indent > 0 || ch != 0x25 {
                break;
            }
            has_directives = true;
            ch = self.advance();
            let mut start = self.position;
            while ch != 0 && !is_ws_or_eol(ch) {
                ch = self.advance();
            }
            let name = self.input[start..self.position].to_vec();
            let mut args: Vec<Vec<u16>> = Vec::new();
            if name.is_empty() {
                return self.fail("directive name must not be less than one character in length");
            }
            while ch != 0 {
                while is_white(ch) {
                    ch = self.advance();
                }
                if ch == 0x23 {
                    loop {
                        ch = self.advance();
                        if ch == 0 || is_eol(ch) {
                            break;
                        }
                    }
                    break;
                }
                if is_eol(ch) {
                    break;
                }
                start = self.position;
                while ch != 0 && !is_ws_or_eol(ch) {
                    ch = self.advance();
                }
                args.push(self.input[start..self.position].to_vec());
            }
            if ch != 0 {
                self.read_line_break()?;
            }
            if name == units("YAML") {
                self.yaml_directive(&args)?;
            } else if name == units("TAG") {
                self.tag_directive(&args)?;
            }
        }
        self.skip_space(true)?;
        if self.line_indent == 0
            && self.ch() == 0x2D
            && self.at(self.position + 1) == 0x2D
            && self.at(self.position + 2) == 0x2D
        {
            self.position += 3;
            self.skip_space(true)?;
        } else if has_directives {
            return self.fail("directives end mark is expected");
        }
        self.compose(self.line_indent - 1, BLOCK_OUT, false, true)?;
        self.skip_space(true)?;
        let document = self.result.clone();
        if self.position == self.line_start && self.document_separator() {
            if self.ch() == 0x2E {
                self.position += 3;
                self.skip_space(true)?;
            }
            return Ok(document);
        }
        if self.position + 1 < self.length {
            return self.fail("end of the stream or a document separator is expected");
        }
        Ok(document)
    }

    fn yaml_directive(&mut self, args: &[Vec<u16>]) -> Result<()> {
        if self.version.is_some() {
            return self.fail("duplication of %YAML directive");
        }
        if args.len() != 1 {
            return self.fail("YAML directive accepts exactly one argument");
        }
        let text = String::from_utf16_lossy(&args[0]);
        let Some((major, minor)) = text.split_once('.') else {
            return self.fail("ill-formed argument of the YAML directive");
        };
        let digits = |part: &str| !part.is_empty() && part.bytes().all(|c| c.is_ascii_digit());
        if !digits(major) || !digits(minor) {
            return self.fail("ill-formed argument of the YAML directive");
        }
        if major.trim_start_matches('0') != "1" {
            return self.fail("unacceptable YAML version of the document");
        }
        self.version = Some(args[0].clone());
        Ok(())
    }

    fn tag_directive(&mut self, args: &[Vec<u16>]) -> Result<()> {
        if args.len() != 2 {
            return self.fail("TAG directive accepts exactly two arguments");
        }
        let (handle, prefix) = (&args[0], &args[1]);
        if !tag_handle(handle) {
            return self.fail("ill-formed tag handle (first argument) of the TAG directive");
        }
        if self.tag_map.contains_key(handle) {
            return self.fail_with(&[
                units("there is a previously declared suffix for \""),
                handle.clone(),
                units("\" tag handle"),
            ]);
        }
        if !tag_uri(prefix) {
            return self.fail("ill-formed tag prefix (second argument) of the TAG directive");
        }
        self.tag_map.insert(handle.clone(), prefix.clone());
        Ok(())
    }
}
