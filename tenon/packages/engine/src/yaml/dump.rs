use std::collections::HashMap;

use super::types;
use crate::json::js_number;

#[derive(Debug, Clone, PartialEq)]
pub enum Item {
    Null,
    Bool(bool),
    Number(f64),
    String(Vec<u16>),
    Undefined,
    Invalid(Vec<u16>),
    Node(usize),
}

#[derive(Debug, Clone, PartialEq)]
pub enum Shape {
    Array(Vec<Item>),
    Object(Vec<(Vec<u16>, Item)>),
    Date(f64),
    Binary(Vec<u8>),
    Boxed(Item),
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Error {
    Kind(Vec<u16>),
    InvalidDate,
    Depth,
}

type Result<T> = std::result::Result<T, Error>;

#[derive(Clone, Copy, PartialEq, Eq)]
enum Tag {
    Implicit,
    Binary,
}

const BINARY_TAG: &str = "tag:yaml.org,2002:binary";
const INDENT: usize = 2;
const LINE_WIDTH: i64 = 80;

const DEPRECATED_BOOLEANS: [&str; 16] = [
    "y", "Y", "yes", "Yes", "YES", "on", "On", "ON", "n", "N", "no", "No", "NO", "off", "Off",
    "OFF",
];

fn units(text: &str) -> Vec<u16> {
    text.encode_utf16().collect()
}

fn is_whitespace(c: u16) -> bool {
    c == 0x20 || c == 0x09
}

fn is_printable(c: u32) -> bool {
    (0x20..=0x7E).contains(&c)
        || ((0xA1..=0xD7FF).contains(&c) && c != 0x2028 && c != 0x2029)
        || ((0xE000..=0xFFFD).contains(&c) && c != 0xFEFF)
        || (0x10000..=0x10FFFF).contains(&c)
}

fn is_ns_char(c: u16) -> bool {
    is_printable(c as u32) && !is_whitespace(c) && c != 0xFEFF && c != 0x0D && c != 0x0A
}

fn is_plain_safe(c: u16, previous: Option<u16>) -> bool {
    is_printable(c as u32)
        && c != 0xFEFF
        && !matches!(c, 0x2C | 0x5B | 0x5D | 0x7B | 0x7D | 0x3A)
        && (c != 0x23 || previous.is_some_and(|before| before != 0 && is_ns_char(before)))
}

fn is_plain_safe_first(c: Option<u16>) -> bool {
    let Some(c) = c else {
        return false;
    };
    is_printable(c as u32)
        && c != 0xFEFF
        && !is_whitespace(c)
        && !matches!(
            c,
            0x2D | 0x3F
                | 0x3A
                | 0x2C
                | 0x5B
                | 0x5D
                | 0x7B
                | 0x7D
                | 0x23
                | 0x26
                | 0x2A
                | 0x21
                | 0x7C
                | 0x3D
                | 0x3E
                | 0x27
                | 0x22
                | 0x25
                | 0x40
                | 0x60
        )
}

fn need_indent_indicator(text: &[u16]) -> bool {
    text.iter().find(|unit| **unit != 0x0A) == Some(&0x20)
}

#[derive(PartialEq, Eq)]
enum Style {
    Plain,
    Single,
    Literal,
    Folded,
    Double,
}

fn ambiguous(text: &[u16], boxed: bool) -> bool {
    match types::implicit(text) {
        Some(
            types::Implicit::Int(_) | types::Implicit::Float(_) | types::Implicit::Timestamp(_),
        ) => true,
        Some(_) => !boxed,
        None => false,
    }
}

fn choose_style(text: &[u16], single_line_only: bool, line_width: i64, boxed: bool) -> Style {
    let mut has_line_break = false;
    let mut has_foldable_line = false;
    let mut previous_line_break: i64 = -1;
    let mut plain = is_plain_safe_first(text.first().copied())
        && !text.last().is_some_and(|c| is_whitespace(*c));
    let foldable = |at: i64, previous: i64| {
        at - previous - 1 > line_width && text.get((previous + 1) as usize) != Some(&0x20)
    };
    for (index, c) in text.iter().copied().enumerate() {
        if !single_line_only && c == 0x0A {
            has_line_break = true;
            has_foldable_line = has_foldable_line || foldable(index as i64, previous_line_break);
            previous_line_break = index as i64;
        } else if !is_printable(c as u32) {
            return Style::Double;
        }
        let previous = index.checked_sub(1).map(|before| text[before]);
        plain = plain && is_plain_safe(c, previous);
    }
    if !single_line_only {
        has_foldable_line = has_foldable_line || foldable(text.len() as i64, previous_line_break);
    }
    if !has_line_break && !has_foldable_line {
        return if plain && !ambiguous(text, boxed) {
            Style::Plain
        } else {
            Style::Single
        };
    }
    if has_foldable_line {
        Style::Folded
    } else {
        Style::Literal
    }
}

fn indent_string(text: &[u16], spaces: usize) -> Vec<u16> {
    let mut out = Vec::with_capacity(text.len() + spaces * 4);
    for line in text.split_inclusive(|unit| *unit == 0x0A) {
        if !line.is_empty() && line != [0x0A] {
            out.extend(std::iter::repeat_n(0x20, spaces));
        }
        out.extend_from_slice(line);
    }
    out
}

fn block_header(text: &[u16], boxed: bool) -> Vec<u16> {
    let mut out = if need_indent_indicator(text) {
        units(&INDENT.to_string())
    } else {
        Vec::new()
    };
    let clip = text.last() == Some(&0x0A);
    let keep =
        clip && (text.len() >= 2 && text[text.len() - 2] == 0x0A || !boxed && text == [0x0A]);
    if keep {
        out.push(0x2B);
    } else if !clip {
        out.push(0x2D);
    }
    out.push(0x0A);
    out
}

fn drop_ending_newline(mut text: Vec<u16>) -> Vec<u16> {
    if text.last() == Some(&0x0A) {
        text.pop();
    }
    text
}

fn fold_line(line: &[u16], width: i64) -> Vec<u16> {
    if line.is_empty() || line[0] == 0x20 {
        return line.to_vec();
    }
    let mut result = Vec::with_capacity(line.len() + 8);
    let (mut start, mut current) = (0usize, 0usize);
    for next in 0..line.len().saturating_sub(1) {
        if line[next] != 0x20 || line[next + 1] == 0x20 {
            continue;
        }
        if next as i64 - start as i64 > width {
            let end = if current > start { current } else { next };
            result.push(0x0A);
            result.extend_from_slice(&line[start..end]);
            start = end + 1;
        }
        current = next;
    }
    result.push(0x0A);
    if line.len() as i64 - start as i64 > width && current > start {
        result.extend_from_slice(&line[start..current]);
        result.push(0x0A);
        result.extend_from_slice(&line[current + 1..]);
    } else {
        result.extend_from_slice(&line[start..]);
    }
    result.remove(0);
    result
}

fn fold_string(text: &[u16], width: i64) -> Vec<u16> {
    let first = text
        .iter()
        .position(|unit| *unit == 0x0A)
        .unwrap_or(text.len());
    let mut result = fold_line(&text[..first], width);
    let mut previous_more_indented = matches!(text.first(), Some(0x0A | 0x20));
    let mut at = first;
    while at < text.len() {
        let breaks = at;
        while at < text.len() && text[at] == 0x0A {
            at += 1;
        }
        let prefix = &text[breaks..at];
        let start = at;
        while at < text.len() && text[at] != 0x0A {
            at += 1;
        }
        let line = &text[start..at];
        let more_indented = line.first() == Some(&0x20);
        result.extend_from_slice(prefix);
        if !previous_more_indented && !more_indented && !line.is_empty() {
            result.push(0x0A);
        }
        result.extend(fold_line(line, width));
        previous_more_indented = more_indented;
    }
    result
}

fn encode_hex(out: &mut Vec<u16>, character: u32) {
    let (handle, length) = match character {
        0..=0xFF => ('x', 2),
        0x100..=0xFFFF => ('u', 4),
        _ => ('U', 8),
    };
    out.extend(units(&format!("\\{handle}{character:0length$X}")));
}

fn escape_string(text: &[u16]) -> Vec<u16> {
    let mut out = Vec::with_capacity(text.len() + 8);
    let mut index = 0;
    while index < text.len() {
        let c = text[index];
        if (0xD800..=0xDBFF).contains(&c) {
            if let Some(next) = text
                .get(index + 1)
                .filter(|next| (0xDC00..=0xDFFF).contains(*next))
            {
                encode_hex(
                    &mut out,
                    (c as u32 - 0xD800) * 0x400 + *next as u32 - 0xDC00 + 0x10000,
                );
                index += 2;
                continue;
            }
        }
        let escape = match c {
            0x00 => Some("\\0"),
            0x07 => Some("\\a"),
            0x08 => Some("\\b"),
            0x09 => Some("\\t"),
            0x0A => Some("\\n"),
            0x0B => Some("\\v"),
            0x0C => Some("\\f"),
            0x0D => Some("\\r"),
            0x1B => Some("\\e"),
            0x22 => Some("\\\""),
            0x5C => Some("\\\\"),
            0x85 => Some("\\N"),
            0xA0 => Some("\\_"),
            0x2028 => Some("\\L"),
            0x2029 => Some("\\P"),
            _ => None,
        };
        match escape {
            Some(sequence) => out.extend(units(sequence)),
            None if is_printable(c as u32) => out.push(c),
            None => encode_hex(&mut out, c as u32),
        }
        index += 1;
    }
    out
}

fn write_scalar(text: &[u16], level: usize, is_key: bool, boxed: bool) -> Vec<u16> {
    if text.is_empty() {
        return units("''");
    }
    if !boxed
        && text.len() <= 3
        && DEPRECATED_BOOLEANS
            .iter()
            .any(|word| word.encode_utf16().eq(text.iter().copied()))
    {
        let mut out = vec![0x27];
        out.extend_from_slice(text);
        out.push(0x27);
        return out;
    }
    let indent = INDENT * level.max(1);
    let line_width = (LINE_WIDTH.min(40)).max(LINE_WIDTH - indent as i64);
    match choose_style(text, is_key, line_width, boxed) {
        Style::Plain => text.to_vec(),
        Style::Single => {
            let mut out = vec![0x27];
            for unit in text {
                out.push(*unit);
                if *unit == 0x27 {
                    out.push(0x27);
                }
            }
            out.push(0x27);
            out
        }
        Style::Literal => {
            let mut out = vec![0x7C];
            out.extend(block_header(text, boxed));
            out.extend(drop_ending_newline(indent_string(text, indent)));
            out
        }
        Style::Folded => {
            let mut out = vec![0x3E];
            out.extend(block_header(text, boxed));
            out.extend(drop_ending_newline(indent_string(
                &fold_string(text, line_width),
                indent,
            )));
            out
        }
        Style::Double => {
            let mut out = vec![0x22];
            out.extend(escape_string(text));
            out.push(0x22);
            out
        }
    }
}

fn base64(bytes: &[u8]) -> Vec<u16> {
    const MAP: &[u8; 65] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/=";
    if bytes.is_empty() {
        return units("AAAA");
    }
    let mut out = Vec::with_capacity(bytes.len().div_ceil(3) * 4);
    for chunk in bytes.chunks(3) {
        let bits = chunk
            .iter()
            .fold(0u32, |acc, byte| (acc << 8) | *byte as u32);
        let picks: [Option<u32>; 4] = match chunk.len() {
            3 => [
                Some(bits >> 18),
                Some(bits >> 12),
                Some(bits >> 6),
                Some(bits),
            ],
            2 => [Some(bits >> 10), Some(bits >> 4), Some(bits << 2), None],
            _ => [Some(bits >> 2), Some(bits << 4), None, None],
        };
        out.extend(
            picks
                .iter()
                .map(|pick| MAP[pick.map_or(64, |bits| (bits & 0x3F) as usize)] as u16),
        );
    }
    out
}

fn days_to_civil(days: i64) -> (i64, i64, i64) {
    let z = days + 719_468;
    let era = z.div_euclid(146_097);
    let doe = z - era * 146_097;
    let yoe = (doe - doe / 1460 + doe / 36_524 - doe / 146_096) / 365;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let day = doy - (153 * mp + 2) / 5 + 1;
    let month = if mp < 10 { mp + 3 } else { mp - 9 };
    let year = yoe + era * 400 + if month <= 2 { 1 } else { 0 };
    (year, month, day)
}

pub fn iso_string(ms: f64) -> Option<String> {
    if !ms.is_finite() || ms.abs() > 8.64e15 {
        return None;
    }
    let ms = ms as i64;
    let days = ms.div_euclid(86_400_000);
    let within = ms.rem_euclid(86_400_000);
    let (year, month, day) = days_to_civil(days);
    let year = if (0..=9999).contains(&year) {
        format!("{year:04}")
    } else if year < 0 {
        format!("-{:06}", -year)
    } else {
        format!("+{year:06}")
    };
    Some(format!(
        "{year}-{month:02}-{day:02}T{:02}:{:02}:{:02}.{:03}Z",
        within / 3_600_000,
        within / 60_000 % 60,
        within / 1000 % 60,
        within % 1000
    ))
}

fn float_text(value: f64) -> String {
    if value.is_nan() {
        return ".nan".into();
    }
    if value == f64::INFINITY {
        return ".inf".into();
    }
    if value == f64::NEG_INFINITY {
        return "-.inf".into();
    }
    if value == 0.0 && value.is_sign_negative() {
        return "-0.0".into();
    }
    let text = js_number(value);
    let digits = text.strip_prefix(['-', '+']).unwrap_or(&text);
    let mantissa = digits.split('e').next().unwrap_or_default();
    if digits.contains('e')
        && !mantissa.is_empty()
        && mantissa.bytes().all(|byte| byte.is_ascii_digit())
    {
        text.replacen('e', ".e", 1)
    } else {
        text
    }
}

struct Dumper<'a> {
    nodes: &'a [Shape],
    duplicates: HashMap<usize, usize>,
    used: Vec<bool>,
    tag: Option<Tag>,
    dump: Vec<u16>,
    depth: usize,
    max_depth: usize,
}

fn inspect(nodes: &[Shape], root: &Item) -> Vec<usize> {
    let mut seen: HashMap<usize, usize> = HashMap::new();
    let mut objects = Vec::new();
    let mut repeated: Vec<usize> = Vec::new();
    let mut stack: Vec<std::slice::Iter<'_, Item>> = Vec::new();
    let mut pairs: Vec<std::slice::Iter<'_, (Vec<u16>, Item)>> = Vec::new();
    let mut frames: Vec<bool> = Vec::new();
    let mut visit = |item: &Item, objects: &mut Vec<usize>| -> Option<usize> {
        let Item::Node(id) = item else {
            return None;
        };
        if let Some(index) = seen.get(id) {
            if !repeated.contains(index) {
                repeated.push(*index);
            }
            return None;
        }
        seen.insert(*id, objects.len());
        objects.push(*id);
        Some(*id)
    };
    let enter = |id: usize, stack: &mut Vec<_>, pairs: &mut Vec<_>, frames: &mut Vec<bool>| {
        match &nodes[id] {
            Shape::Array(items) => {
                stack.push(items.iter());
                frames.push(true);
            }
            Shape::Object(entries) => {
                pairs.push(entries.iter());
                frames.push(false);
            }
            _ => {}
        }
    };
    if let Some(id) = visit(root, &mut objects) {
        enter(id, &mut stack, &mut pairs, &mut frames);
    }
    while let Some(is_array) = frames.last().copied() {
        let next = if is_array {
            stack.last_mut().and_then(Iterator::next)
        } else {
            pairs
                .last_mut()
                .and_then(Iterator::next)
                .map(|(_, item)| item)
        };
        match next {
            Some(item) => {
                if let Some(id) = visit(item, &mut objects) {
                    enter(id, &mut stack, &mut pairs, &mut frames);
                }
            }
            None => {
                frames.pop();
                if is_array {
                    stack.pop();
                } else {
                    pairs.pop();
                }
            }
        }
    }
    repeated.into_iter().map(|index| objects[index]).collect()
}

impl Dumper<'_> {
    fn next_line(&self, level: usize) -> Vec<u16> {
        let mut out = vec![0x0A];
        out.extend(std::iter::repeat_n(0x20, INDENT * level));
        out
    }

    fn write_key(&mut self, level: usize, key: &[u16], is_key: bool) {
        self.tag = None;
        self.dump = write_scalar(key, level, is_key, false);
    }

    fn write_node(
        &mut self,
        level: usize,
        item: &Item,
        block: bool,
        compact: bool,
        is_key: bool,
    ) -> Result<()> {
        if self.depth >= self.max_depth {
            return Err(Error::Depth);
        }
        self.depth += 1;
        let written = self.write(level, item, block, compact, is_key);
        self.depth -= 1;
        written
    }

    fn write(
        &mut self,
        level: usize,
        item: &Item,
        block: bool,
        mut compact: bool,
        is_key: bool,
    ) -> Result<()> {
        self.tag = None;
        let mut text: Option<Vec<u16>> = None;
        let mut container = None;
        match item {
            Item::Null => {
                self.tag = Some(Tag::Implicit);
                self.dump = units("null");
                return Ok(());
            }
            Item::Bool(value) => {
                self.tag = Some(Tag::Implicit);
                self.dump = units(if *value { "true" } else { "false" });
                return Ok(());
            }
            Item::Number(value) => {
                self.tag = Some(Tag::Implicit);
                let integer = value.is_finite()
                    && value.fract() == 0.0
                    && !(*value == 0.0 && value.is_sign_negative());
                self.dump = units(&if integer {
                    js_number(*value)
                } else {
                    float_text(*value)
                });
                return Ok(());
            }
            Item::String(value) => {
                self.dump = write_scalar(value, level, is_key, false);
                return Ok(());
            }
            Item::Undefined => return Err(Error::Kind(units("[object Undefined]"))),
            Item::Invalid(kind) => return Err(Error::Kind(kind.clone())),
            Item::Node(id) => match &self.nodes[*id] {
                Shape::Date(ms) => {
                    self.tag = Some(Tag::Implicit);
                    self.dump = units(&iso_string(*ms).ok_or(Error::InvalidDate)?);
                    return Ok(());
                }
                Shape::Binary(bytes) => {
                    self.tag = Some(Tag::Binary);
                    text = Some(base64(bytes));
                }
                Shape::Boxed(Item::String(value)) => {
                    self.dump = write_scalar(value, level, is_key, true);
                    return Ok(());
                }
                Shape::Boxed(Item::Number(value)) if value.is_infinite() => {
                    self.tag = Some(Tag::Implicit);
                    self.dump = units(if *value > 0.0 {
                        "Infinity"
                    } else {
                        "-Infinity"
                    });
                    return Ok(());
                }
                Shape::Boxed(value) => return self.write(level, value, block, compact, is_key),
                _ => container = Some(*id),
            },
        }
        let duplicate = container.and_then(|id| self.duplicates.get(&id).copied());
        if self.tag == Some(Tag::Binary) || duplicate.is_some() {
            compact = false;
        }
        if let Some(index) = duplicate {
            if self.used[index] {
                self.dump = units(&format!("*ref_{index}"));
                return Ok(());
            }
            self.used[index] = true;
        }
        if let Some(text) = text {
            self.dump = write_scalar(&text, level, is_key, false);
            if self.tag == Some(Tag::Binary) {
                let mut out = units(&format!("!<{BINARY_TAG}> "));
                out.append(&mut self.dump);
                self.dump = out;
            }
            return Ok(());
        }
        let Some(id) = container else {
            return Ok(());
        };
        let nodes = self.nodes;
        let empty = match &nodes[id] {
            Shape::Array(items) => items.is_empty(),
            Shape::Object(entries) => entries.is_empty(),
            _ => true,
        };
        let is_block = block && !empty;
        match &nodes[id] {
            Shape::Array(items) if is_block => self.write_block_sequence(level, items, compact)?,
            Shape::Array(items) => self.write_flow_sequence(level, items)?,
            Shape::Object(entries) if is_block => {
                self.write_block_mapping(level, entries, compact)?
            }
            Shape::Object(entries) => self.write_flow_mapping(level, entries)?,
            _ => {}
        }
        if let Some(index) = duplicate {
            let mut out = units(&format!("&ref_{index}"));
            if !is_block {
                out.push(0x20);
            }
            out.append(&mut self.dump);
            self.dump = out;
        }
        Ok(())
    }

    fn write_flow_sequence(&mut self, level: usize, items: &[Item]) -> Result<()> {
        let tag = self.tag;
        let mut result = Vec::new();
        for (index, item) in items.iter().enumerate() {
            self.write_node(level, item, false, false, false)?;
            if index != 0 {
                result.extend(units(", "));
            }
            result.append(&mut self.dump);
        }
        self.tag = tag;
        let mut out = vec![0x5B];
        out.extend(result);
        out.push(0x5D);
        self.dump = out;
        Ok(())
    }

    fn write_block_sequence(&mut self, level: usize, items: &[Item], compact: bool) -> Result<()> {
        let tag = self.tag;
        let mut result = Vec::new();
        for (index, item) in items.iter().enumerate() {
            self.write_node(level + 1, item, true, true, false)?;
            if !compact || index != 0 {
                result.extend(self.next_line(level));
            }
            result.extend(units(if self.dump.first() == Some(&0x0A) {
                "-"
            } else {
                "- "
            }));
            result.append(&mut self.dump);
        }
        self.tag = tag;
        self.dump = if result.is_empty() {
            units("[]")
        } else {
            result
        };
        Ok(())
    }

    fn write_flow_mapping(&mut self, level: usize, entries: &[(Vec<u16>, Item)]) -> Result<()> {
        let tag = self.tag;
        let mut result = Vec::new();
        for (index, (key, value)) in entries.iter().enumerate() {
            let mut pair = Vec::new();
            if index != 0 {
                pair.extend(units(", "));
            }
            self.write_key(level, key, false);
            if self.dump.len() > 1024 {
                pair.extend(units("? "));
            }
            pair.append(&mut self.dump);
            pair.extend(units(": "));
            self.write_node(level, value, false, false, false)?;
            pair.append(&mut self.dump);
            result.extend(pair);
        }
        self.tag = tag;
        let mut out = vec![0x7B];
        out.extend(result);
        out.push(0x7D);
        self.dump = out;
        Ok(())
    }

    fn write_block_mapping(
        &mut self,
        level: usize,
        entries: &[(Vec<u16>, Item)],
        compact: bool,
    ) -> Result<()> {
        let tag = self.tag;
        let mut result = Vec::new();
        for (index, (key, value)) in entries.iter().enumerate() {
            let mut pair = Vec::new();
            if !compact || index != 0 {
                pair.extend(self.next_line(level));
            }
            self.write_key(level + 1, key, true);
            let explicit =
                self.tag.is_some_and(|tag| tag != Tag::Implicit) || self.dump.len() > 1024;
            if explicit {
                pair.extend(units(if self.dump.first() == Some(&0x0A) {
                    "?"
                } else {
                    "? "
                }));
            }
            pair.append(&mut self.dump);
            if explicit {
                pair.extend(self.next_line(level));
            }
            self.write_node(level + 1, value, true, explicit, false)?;
            pair.extend(units(if self.dump.first() == Some(&0x0A) {
                ":"
            } else {
                ": "
            }));
            pair.append(&mut self.dump);
            result.extend(pair);
        }
        self.tag = tag;
        self.dump = if result.is_empty() {
            units("{}")
        } else {
            result
        };
        Ok(())
    }
}

pub fn dump(nodes: &[Shape], root: &Item, max_depth: usize) -> Result<Vec<u16>> {
    let duplicates: HashMap<usize, usize> = inspect(nodes, root)
        .into_iter()
        .enumerate()
        .map(|(index, id)| (id, index))
        .collect();
    let mut dumper = Dumper {
        nodes,
        used: vec![false; duplicates.len()],
        duplicates,
        tag: None,
        dump: Vec::new(),
        depth: 0,
        max_depth,
    };
    dumper.write_node(0, root, true, true, false)?;
    let mut out = dumper.dump;
    out.push(0x0A);
    Ok(out)
}

enum Json {
    Null,
    Bool(bool),
    Number(f64),
    String(Vec<u16>),
    Array(Vec<Json>),
}

struct Reader<'a> {
    text: &'a [u16],
    at: usize,
}

impl Reader<'_> {
    fn skip(&mut self) {
        while matches!(self.text.get(self.at), Some(0x09 | 0x0A | 0x0D | 0x20)) {
            self.at += 1;
        }
    }

    fn literal(&mut self, word: &str, value: Json) -> Option<Json> {
        let span = self.text.get(self.at..self.at + word.len())?;
        if !word.encode_utf16().eq(span.iter().copied()) {
            return None;
        }
        self.at += word.len();
        Some(value)
    }

    fn value(&mut self) -> Option<Json> {
        self.skip();
        match *self.text.get(self.at)? {
            0x6E => self.literal("null", Json::Null),
            0x74 => self.literal("true", Json::Bool(true)),
            0x66 => self.literal("false", Json::Bool(false)),
            0x22 => self.string().map(Json::String),
            0x5B => {
                self.at += 1;
                let mut items = Vec::new();
                self.skip();
                if self.text.get(self.at) == Some(&0x5D) {
                    self.at += 1;
                    return Some(Json::Array(items));
                }
                loop {
                    items.push(self.value()?);
                    self.skip();
                    match *self.text.get(self.at)? {
                        0x2C => self.at += 1,
                        0x5D => {
                            self.at += 1;
                            return Some(Json::Array(items));
                        }
                        _ => return None,
                    }
                }
            }
            _ => {
                let start = self.at;
                while self.text.get(self.at).is_some_and(|unit| {
                    matches!(*unit, 0x2B | 0x2D | 0x2E | 0x30..=0x39 | 0x45 | 0x65)
                }) {
                    self.at += 1;
                }
                let mut digits = [0u8; 32];
                let span = self
                    .text
                    .get(start..self.at)
                    .filter(|span| span.len() <= digits.len())?;
                for (slot, unit) in digits.iter_mut().zip(span) {
                    *slot = *unit as u8;
                }
                std::str::from_utf8(&digits[..span.len()])
                    .ok()?
                    .parse()
                    .ok()
                    .map(Json::Number)
            }
        }
    }

    fn string(&mut self) -> Option<Vec<u16>> {
        self.at += 1;
        let mut out = Vec::new();
        loop {
            let unit = *self.text.get(self.at)?;
            self.at += 1;
            match unit {
                0x22 => return Some(out),
                0x5C => {
                    let escape = *self.text.get(self.at)?;
                    self.at += 1;
                    out.push(match escape {
                        0x62 => 0x08,
                        0x66 => 0x0C,
                        0x6E => 0x0A,
                        0x72 => 0x0D,
                        0x74 => 0x09,
                        0x75 => {
                            let hex =
                                String::from_utf16(self.text.get(self.at..self.at + 4)?).ok()?;
                            self.at += 4;
                            u16::from_str_radix(&hex, 16).ok()?
                        }
                        other => other,
                    });
                }
                other => out.push(other),
            }
        }
    }
}

fn item(json: Json, count: usize) -> Option<Item> {
    Some(match json {
        Json::Null => Item::Null,
        Json::Bool(value) => Item::Bool(value),
        Json::Number(value) => Item::Number(value),
        Json::String(value) => Item::String(value),
        Json::Array(parts) => match <[Json; 1]>::try_from(parts) {
            Ok([Json::Number(id)]) if (id as usize) < count && id.fract() == 0.0 => {
                Item::Node(id as usize)
            }
            Ok([Json::String(kind)]) if kind == [0x75] => Item::Undefined,
            Ok(_) => return None,
            Err(parts) => match <[Json; 2]>::try_from(parts).ok()? {
                [Json::String(kind), Json::String(value)] if kind == [0x78] => Item::Invalid(value),
                [Json::String(kind), Json::String(value)] if kind == [0x6E] => {
                    Item::Number(match String::from_utf16(&value).ok()?.as_str() {
                        "NaN" => f64::NAN,
                        "Infinity" => f64::INFINITY,
                        "-Infinity" => f64::NEG_INFINITY,
                        "-0" => -0.0,
                        _ => return None,
                    })
                }
                _ => return None,
            },
        },
    })
}

fn shape(json: Json, count: usize) -> Option<Shape> {
    let Json::Array(parts) = json else {
        return None;
    };
    let mut parts = parts.into_iter();
    let Json::String(kind) = parts.next()? else {
        return None;
    };
    Some(match kind.as_slice() {
        [0x61] => Shape::Array(parts.map(|part| item(part, count)).collect::<Option<_>>()?),
        [0x6F] => {
            let mut entries = Vec::with_capacity(parts.len() / 2);
            while let Some(key) = parts.next() {
                let Json::String(key) = key else {
                    return None;
                };
                entries.push((key, item(parts.next()?, count)?));
            }
            Shape::Object(entries)
        }
        [0x64] => Shape::Date(match (parts.next(), parts.next()) {
            (Some(Json::Number(ms)), None) => ms,
            _ => f64::NAN,
        }),
        [0x42] => Shape::Boxed(Item::Bool(true)),
        [0x4E] => match item(parts.next()?, count)? {
            Item::Number(value) => Shape::Boxed(Item::Number(value)),
            _ => return None,
        },
        [0x53] => match parts.next()? {
            Json::String(value) => Shape::Boxed(Item::String(value)),
            _ => return None,
        },
        [0x62] => Shape::Binary(
            parts
                .map(|part| match part {
                    Json::Number(byte) => Some(byte as u8),
                    _ => None,
                })
                .collect::<Option<_>>()?,
        ),
        _ => return None,
    })
}

pub fn decode(encoded: &[u16]) -> Option<(Vec<Shape>, Item)> {
    let mut reader = Reader {
        text: encoded,
        at: 0,
    };
    let Json::Array(parts) = reader.value()? else {
        return None;
    };
    let mut parts = parts.into_iter();
    let root = parts.next()?;
    let count = parts.len();
    let shapes = parts
        .map(|node| shape(node, count))
        .collect::<Option<Vec<_>>>()?;
    Some((shapes, item(root, count)?))
}
