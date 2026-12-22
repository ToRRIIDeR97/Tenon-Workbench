use std::borrow::Cow;
use std::fmt;
use std::io::Write;

use serde::de::{DeserializeSeed, Deserializer, IgnoredAny, MapAccess, SeqAccess, Visitor};
use serde::Deserialize;
use serde_json::Value;

use crate::sessions::array_index;

#[derive(Clone, Copy)]
pub enum Kind {
    Str,
    Bool,
    Num,
    Lit(&'static [&'static str]),
}

pub struct Field {
    pub name: &'static str,
    pub kind: Kind,
    pub required: bool,
}

pub const fn req(name: &'static str, kind: Kind) -> Field {
    Field {
        name,
        kind,
        required: true,
    }
}

pub const fn opt(name: &'static str, kind: Kind) -> Field {
    Field {
        name,
        kind,
        required: false,
    }
}

#[derive(Debug, Clone, Default, PartialEq)]
pub enum Slot<'a> {
    #[default]
    Missing,
    Null,
    Bool(bool),
    Num(f64),
    Str(Cow<'a, str>),
    Other,
}

impl<'a> Slot<'a> {
    pub fn present(&self) -> bool {
        !matches!(self, Slot::Missing)
    }

    pub fn truthy(&self) -> bool {
        match self {
            Slot::Missing | Slot::Null => false,
            Slot::Bool(flag) => *flag,
            Slot::Num(number) => *number != 0.0 && !number.is_nan(),
            Slot::Str(text) => !text.is_empty(),
            Slot::Other => true,
        }
    }

    pub fn raw(&self) -> Option<&str> {
        match self {
            Slot::Str(text) => Some(text),
            _ => None,
        }
    }

    pub fn text(&self) -> Option<&str> {
        self.raw().filter(|text| !text.is_empty())
    }

    pub fn trimmed(&self) -> Slot<'a> {
        match self {
            Slot::Str(Cow::Borrowed(text)) => Slot::Str(Cow::Borrowed(js_trim(text))),
            Slot::Str(Cow::Owned(text)) => Slot::Str(Cow::Owned(js_trim(text).to_owned())),
            other => other.clone(),
        }
    }

    pub fn number(&self) -> Option<f64> {
        match self {
            Slot::Num(number) => Some(*number),
            _ => None,
        }
    }

    fn fits(&self, kind: Kind) -> bool {
        match (kind, self) {
            (Kind::Str, Slot::Str(_)) | (Kind::Bool, Slot::Bool(_)) | (Kind::Num, Slot::Num(_)) => {
                true
            }
            (Kind::Lit(options), Slot::Str(text)) => options.contains(&text.as_ref()),
            _ => false,
        }
    }
}

struct Text<'a>(Cow<'a, str>);

impl<'de> Deserialize<'de> for Text<'de> {
    fn deserialize<D: Deserializer<'de>>(deserializer: D) -> Result<Self, D::Error> {
        struct TextVisitor;
        impl<'de> Visitor<'de> for TextVisitor {
            type Value = Text<'de>;
            fn expecting(&self, formatter: &mut fmt::Formatter) -> fmt::Result {
                formatter.write_str("a string")
            }
            fn visit_borrowed_str<E>(self, value: &'de str) -> Result<Self::Value, E> {
                Ok(Text(Cow::Borrowed(value)))
            }
            fn visit_str<E>(self, value: &str) -> Result<Self::Value, E> {
                Ok(Text(Cow::Owned(value.to_owned())))
            }
            fn visit_string<E>(self, value: String) -> Result<Self::Value, E> {
                Ok(Text(Cow::Owned(value)))
            }
        }
        deserializer.deserialize_str(TextVisitor)
    }
}

impl<'de> Deserialize<'de> for Slot<'de> {
    fn deserialize<D: Deserializer<'de>>(deserializer: D) -> Result<Self, D::Error> {
        struct SlotVisitor;
        impl<'de> Visitor<'de> for SlotVisitor {
            type Value = Slot<'de>;
            fn expecting(&self, formatter: &mut fmt::Formatter) -> fmt::Result {
                formatter.write_str("a JSON value")
            }
            fn visit_bool<E>(self, value: bool) -> Result<Self::Value, E> {
                Ok(Slot::Bool(value))
            }
            fn visit_i64<E>(self, value: i64) -> Result<Self::Value, E> {
                Ok(Slot::Num(value as f64))
            }
            fn visit_u64<E>(self, value: u64) -> Result<Self::Value, E> {
                Ok(Slot::Num(value as f64))
            }
            fn visit_f64<E>(self, value: f64) -> Result<Self::Value, E> {
                Ok(Slot::Num(value))
            }
            fn visit_borrowed_str<E>(self, value: &'de str) -> Result<Self::Value, E> {
                Ok(Slot::Str(Cow::Borrowed(value)))
            }
            fn visit_str<E>(self, value: &str) -> Result<Self::Value, E> {
                Ok(Slot::Str(Cow::Owned(value.to_owned())))
            }
            fn visit_string<E>(self, value: String) -> Result<Self::Value, E> {
                Ok(Slot::Str(Cow::Owned(value)))
            }
            fn visit_unit<E>(self) -> Result<Self::Value, E> {
                Ok(Slot::Null)
            }
            fn visit_seq<A: SeqAccess<'de>>(self, mut seq: A) -> Result<Self::Value, A::Error> {
                while seq.next_element::<IgnoredAny>()?.is_some() {}
                Ok(Slot::Other)
            }
            fn visit_map<A: MapAccess<'de>>(self, mut map: A) -> Result<Self::Value, A::Error> {
                while map.next_entry::<IgnoredAny, IgnoredAny>()?.is_some() {}
                Ok(Slot::Other)
            }
        }
        deserializer.deserialize_any(SlotVisitor)
    }
}

pub enum Key<'a> {
    Known(usize),
    Extra(Cow<'a, str>, Value),
}

pub struct Record<'a> {
    pub slots: Vec<Slot<'a>>,
    pub order: Vec<Key<'a>>,
}

impl<'a> Record<'a> {
    pub fn get(&self, index: usize) -> &Slot<'a> {
        &self.slots[index]
    }

    pub fn set(&mut self, index: usize, slot: Slot<'a>) {
        if !slot.present() {
            self.order
                .retain(|key| !matches!(key, Key::Known(known) if *known == index));
        }
        self.slots[index] = slot;
    }

    pub fn conforms(&self, fields: &[Field]) -> bool {
        fields
            .iter()
            .zip(&self.slots)
            .all(|(field, slot)| match slot {
                Slot::Missing => !field.required,
                slot => slot.fits(field.kind),
            })
    }
}

#[derive(Clone, Copy)]
pub struct Shape {
    pub fields: &'static [Field],
    pub keep: bool,
}

struct RecordVisitor(Shape);

macro_rules! skip_scalars {
    ($($method:ident: $type:ty),*) => {
        $(fn $method<E>(self, _: $type) -> Result<Self::Value, E> {
            Ok(None)
        })*
    };
}

impl<'de> Visitor<'de> for RecordVisitor {
    type Value = Option<Record<'de>>;

    fn expecting(&self, formatter: &mut fmt::Formatter) -> fmt::Result {
        formatter.write_str("a JSON value")
    }

    skip_scalars!(visit_bool: bool, visit_i64: i64, visit_u64: u64, visit_f64: f64, visit_str: &str);

    fn visit_unit<E>(self) -> Result<Self::Value, E> {
        Ok(None)
    }

    fn visit_seq<A: SeqAccess<'de>>(self, mut seq: A) -> Result<Self::Value, A::Error> {
        while seq.next_element::<IgnoredAny>()?.is_some() {}
        Ok(None)
    }

    fn visit_map<A: MapAccess<'de>>(self, mut map: A) -> Result<Self::Value, A::Error> {
        let Shape { fields, keep } = self.0;
        let mut record = Record {
            slots: vec![Slot::Missing; fields.len()],
            order: if keep {
                Vec::with_capacity(fields.len())
            } else {
                Vec::new()
            },
        };
        while let Some(Text(key)) = map.next_key::<Text<'de>>()? {
            match fields.iter().position(|field| field.name == key) {
                Some(index) => {
                    let slot = map.next_value::<Slot<'de>>()?;
                    if keep && !record.slots[index].present() {
                        record.order.push(Key::Known(index));
                    }
                    record.slots[index] = slot;
                }
                None if keep => {
                    let value = map.next_value::<Value>()?;
                    match record
                        .order
                        .iter_mut()
                        .find(|existing| matches!(existing, Key::Extra(name, _) if *name == key))
                    {
                        Some(Key::Extra(_, existing)) => *existing = value,
                        _ => record.order.push(Key::Extra(key, value)),
                    }
                }
                None => {
                    map.next_value::<IgnoredAny>()?;
                }
            }
        }
        Ok(Some(record))
    }
}

impl<'de> DeserializeSeed<'de> for Shape {
    type Value = Option<Record<'de>>;

    fn deserialize<D: Deserializer<'de>>(self, deserializer: D) -> Result<Self::Value, D::Error> {
        deserializer.deserialize_any(RecordVisitor(self))
    }
}

pub type List<'a> = Option<Vec<Option<Record<'a>>>>;

#[derive(Clone, Copy)]
pub struct ListShape(pub Shape);

struct ListVisitor(Shape);

impl<'de> Visitor<'de> for ListVisitor {
    type Value = List<'de>;

    fn expecting(&self, formatter: &mut fmt::Formatter) -> fmt::Result {
        formatter.write_str("a JSON value")
    }

    skip_scalars!(visit_bool: bool, visit_i64: i64, visit_u64: u64, visit_f64: f64, visit_str: &str);

    fn visit_unit<E>(self) -> Result<Self::Value, E> {
        Ok(None)
    }

    fn visit_map<A: MapAccess<'de>>(self, mut map: A) -> Result<Self::Value, A::Error> {
        while map.next_entry::<IgnoredAny, IgnoredAny>()?.is_some() {}
        Ok(None)
    }

    fn visit_seq<A: SeqAccess<'de>>(self, mut seq: A) -> Result<Self::Value, A::Error> {
        let mut items = Vec::with_capacity(seq.size_hint().unwrap_or(0));
        while let Some(item) = seq.next_element_seed(self.0)? {
            items.push(item);
        }
        Ok(Some(items))
    }
}

impl<'de> DeserializeSeed<'de> for ListShape {
    type Value = List<'de>;

    fn deserialize<D: Deserializer<'de>>(self, deserializer: D) -> Result<Self::Value, D::Error> {
        deserializer.deserialize_any(ListVisitor(self.0))
    }
}

pub fn parse_list<'a>(source: &'a str, shape: Shape) -> Result<List<'a>, serde_json::Error> {
    let mut deserializer = serde_json::Deserializer::from_str(source);
    let list = ListShape(shape).deserialize(&mut deserializer)?;
    deserializer.end()?;
    Ok(list)
}

pub fn is_js_space(c: char) -> bool {
    matches!(
        c,
        '\u{0009}'
            | '\u{000A}'
            | '\u{000B}'
            | '\u{000C}'
            | '\u{000D}'
            | '\u{0020}'
            | '\u{00A0}'
            | '\u{1680}'
            | '\u{2000}'
            ..='\u{200A}'
                | '\u{2028}'
                | '\u{2029}'
                | '\u{202F}'
                | '\u{205F}'
                | '\u{3000}'
                | '\u{FEFF}'
    )
}

pub fn js_trim(text: &str) -> &str {
    text.trim_matches(is_js_space)
}

pub fn code_points(text: &str) -> usize {
    text.chars().count()
}

pub fn utf16_len(text: &str) -> usize {
    text.encode_utf16().count()
}

pub fn js_number(value: f64) -> String {
    if !value.is_finite() {
        return "null".into();
    }
    if value == 0.0 {
        return "0".into();
    }
    let sign = if value < 0.0 { "-" } else { "" };
    let scientific = format!("{:e}", value.abs());
    let (mantissa, exponent) = scientific.split_once('e').unwrap_or((&scientific, "0"));
    let digits: String = mantissa.chars().filter(char::is_ascii_digit).collect();
    let k = digits.len() as i64;
    let n = exponent.parse::<i64>().unwrap_or(0) + 1;
    let body = if k <= n && n <= 21 {
        format!("{digits}{}", "0".repeat((n - k) as usize))
    } else if 0 < n && n <= 21 {
        format!("{}.{}", &digits[..n as usize], &digits[n as usize..])
    } else if -6 < n && n <= 0 {
        format!("0.{}{digits}", "0".repeat((-n) as usize))
    } else {
        let tail = if k > 1 {
            format!(".{}", &digits[1..])
        } else {
            String::new()
        };
        let e = n - 1;
        format!(
            "{}{tail}e{}{e}",
            &digits[..1],
            if e >= 0 { "+" } else { "" }
        )
    };
    format!("{sign}{body}")
}

pub fn write_string(out: &mut Vec<u8>, text: &str) {
    if text
        .bytes()
        .any(|byte| byte < 0x20 || byte == b'"' || byte == b'\\')
    {
        let _ = serde_json::to_writer(&mut *out, text);
        return;
    }
    out.push(b'"');
    out.extend_from_slice(text.as_bytes());
    out.push(b'"');
}

fn write_plain(out: &mut Vec<u8>, value: &Value) {
    match value {
        Value::Null => out.extend_from_slice(b"null"),
        Value::Bool(flag) => out.extend_from_slice(if *flag { b"true" } else { b"false" }),
        Value::Number(number) => {
            let number = number.as_f64().unwrap_or_default();
            out.extend_from_slice(js_number(number).as_bytes());
        }
        Value::String(text) => write_string(out, text),
        Value::Array(items) => {
            out.push(b'[');
            for (index, item) in items.iter().enumerate() {
                if index > 0 {
                    out.push(b',');
                }
                write_plain(out, item);
            }
            out.push(b']');
        }
        Value::Object(map) => {
            let mut entries: Vec<_> = map.iter().collect();
            entries.sort_by_key(|(key, _)| array_index(key).map_or(u64::MAX, u64::from));
            out.push(b'{');
            for (index, (key, value)) in entries.into_iter().enumerate() {
                if index > 0 {
                    out.push(b',');
                }
                write_string(out, key);
                out.push(b':');
                write_plain(out, value);
            }
            out.push(b'}');
        }
    }
}

pub fn stringify(value: &Value) -> String {
    let mut out = Vec::new();
    write_plain(&mut out, value);
    String::from_utf8(out).unwrap_or_default()
}

pub fn write_slot(out: &mut Vec<u8>, slot: &Slot) {
    match slot {
        Slot::Missing | Slot::Null | Slot::Other => out.extend_from_slice(b"null"),
        Slot::Bool(flag) => out.extend_from_slice(if *flag { b"true" } else { b"false" }),
        Slot::Num(number) => out.extend_from_slice(js_number(*number).as_bytes()),
        Slot::Str(text) => write_string(out, text),
    }
}

pub fn write_record_compact(out: &mut Vec<u8>, record: &Record, fields: &[Field]) {
    out.push(b'{');
    let mut first = true;
    for (field, slot) in fields.iter().zip(&record.slots) {
        if !slot.present() {
            continue;
        }
        if !first {
            out.push(b',');
        }
        first = false;
        write_string(out, field.name);
        out.push(b':');
        write_slot(out, slot);
    }
    out.push(b'}');
}

const SPACES: &str = "                                ";

pub fn write_record_pretty(out: &mut Vec<u8>, record: &Record, fields: &[Field], indent: usize) {
    let inner = &SPACES[..indent + 2];
    out.push(b'{');
    let mut first = true;
    let declared: Vec<Key> = if record.order.is_empty() {
        (0..fields.len())
            .filter(|index| record.slots[*index].present())
            .map(Key::Known)
            .collect()
    } else {
        Vec::new()
    };
    let keys = if record.order.is_empty() {
        &declared
    } else {
        &record.order
    };
    for key in keys {
        if !first {
            out.push(b',');
        }
        first = false;
        out.push(b'\n');
        out.extend_from_slice(inner.as_bytes());
        match key {
            Key::Known(index) => {
                write_string(out, fields[*index].name);
                out.extend_from_slice(b": ");
                write_slot(out, &record.slots[*index]);
            }
            Key::Extra(name, value) => {
                write_string(out, name);
                out.extend_from_slice(b": ");
                let nested = serde_json::to_string_pretty(value).unwrap_or_default();
                let _ = write!(out, "{}", nested.replace('\n', &format!("\n{inner}")));
            }
        }
    }
    if !first {
        out.push(b'\n');
        out.extend_from_slice(&SPACES.as_bytes()[..indent]);
    }
    out.push(b'}');
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn trims_like_javascript() {
        assert_eq!(js_trim("\u{FEFF} a \u{3000}"), "a");
        assert_eq!(js_trim("\u{0085}a"), "\u{0085}a");
    }

    #[test]
    fn formats_numbers_like_javascript() {
        assert_eq!(js_number(3.0), "3");
        assert_eq!(js_number(-0.0), "0");
        assert_eq!(js_number(2.5), "2.5");
        assert_eq!(js_number(1e21), "1e+21");
        assert_eq!(js_number(1.5e22), "1.5e+22");
        assert_eq!(js_number(1e20), "100000000000000000000");
        assert_eq!(js_number(1e-7), "1e-7");
        assert_eq!(js_number(0.000001), "0.000001");
        assert_eq!(js_number(0.1), "0.1");
    }

    #[test]
    fn keeps_unknown_keys_in_place_when_asked() {
        const FIELDS: &[Field] = &[req("id", Kind::Str), opt("n", Kind::Num)];
        let list = parse_list(
            r#"[{"x":{"a":[1,{}]},"id":"é\u0001","n":3.0,"id":"b"}]"#,
            Shape {
                fields: FIELDS,
                keep: true,
            },
        )
        .unwrap()
        .unwrap();
        let record = list[0].as_ref().unwrap();
        let mut out = Vec::new();
        write_record_pretty(&mut out, record, FIELDS, 4);
        assert_eq!(
            String::from_utf8(out).unwrap(),
            "{\n      \"x\": {\n        \"a\": [\n          1,\n          {}\n        ]\n      },\n      \"id\": \"b\",\n      \"n\": 3\n    }"
        );
    }
}
