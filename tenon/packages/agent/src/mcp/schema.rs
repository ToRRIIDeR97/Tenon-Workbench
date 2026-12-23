use std::collections::HashSet;
use std::net::{Ipv4Addr, Ipv6Addr};
use std::sync::LazyLock;

use regex::Regex;
use serde_json::{Map, Value};
use tenon_engine::json::{code_points, js_number};

const META_SCHEMA: &str = "http://json-schema.org/draft-07/schema";
const MAX_DEPTH: usize = 200;

#[derive(Clone, Debug)]
pub struct Schema {
    root: Value,
}

struct Check<'a> {
    root: &'a Value,
    depth: usize,
}

fn pattern(source: &str) -> Regex {
    Regex::new(source).expect("a fixed pattern")
}

static DATE: LazyLock<Regex> = LazyLock::new(|| pattern(r"^(\d{4})-(\d\d)-(\d\d)$"));
static TIME: LazyLock<Regex> = LazyLock::new(|| {
    pattern(r"(?i)^(\d\d):(\d\d):(\d\d(?:\.\d+)?)(?:z|([+-])(\d\d)(?::?(\d\d))?)$")
});
static EMAIL: LazyLock<Regex> = LazyLock::new(|| {
    pattern(
        r"(?i)^[a-z0-9!#$%&'*+/=?^_`{|}~-]+(?:\.[a-z0-9!#$%&'*+/=?^_`{|}~-]+)*@(?:[a-z0-9](?:[a-z0-9-]*[a-z0-9])?\.)+[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$",
    )
});
static HOST_NAME: LazyLock<Regex> = LazyLock::new(|| {
    pattern(
        r"(?i)^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)*\.?$",
    )
});
static UUID: LazyLock<Regex> =
    LazyLock::new(|| pattern(r"(?i)^(?:urn:uuid:)?[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$"));
static ADDRESS: LazyLock<Regex> = LazyLock::new(|| {
    pattern(
        r##"(?i)^[a-z][a-z0-9+.-]*:(?:[a-z0-9._~!$&'()*+,;=:@/?#\[\]-]|%[0-9a-f]{2}|")(?:[a-z0-9._~!$&'()*+,;=:@/?#\[\]-]|%[0-9a-f]{2}|")*$"##,
    )
});

fn is_date(text: &str) -> bool {
    let Some(parts) = DATE.captures(text) else {
        return false;
    };
    let part = |at: usize| parts[at].parse::<u32>().unwrap_or_default();
    let (year, month, day) = (part(1), part(2), part(3));
    let leap = year % 4 == 0 && (year % 100 != 0 || year % 400 == 0);
    let days = match month {
        2 if leap => 29,
        2 => 28,
        4 | 6 | 9 | 11 => 30,
        1..=12 => 31,
        _ => 0,
    };
    (1..=days).contains(&day)
}

fn is_time(text: &str) -> bool {
    let Some(parts) = TIME.captures(text) else {
        return false;
    };
    let part = |at: usize| parts.get(at).and_then(|part| part.as_str().parse().ok());
    let part = |at: usize| part(at).unwrap_or(0.0_f64);
    let (hour, minute, second) = (part(1), part(2), part(3));
    let (zone_hour, zone_minute) = (part(5), part(6));
    if zone_hour > 23.0 || zone_minute > 59.0 {
        return false;
    }
    if hour <= 23.0 && minute <= 59.0 && second < 60.0 {
        return true;
    }
    let sign = if parts.get(4).is_some_and(|sign| sign.as_str() == "-") {
        -1.0
    } else {
        1.0
    };
    let minute = minute - zone_minute * sign;
    let hour = hour - zone_hour * sign - if minute < 0.0 { 1.0 } else { 0.0 };
    (hour == 23.0 || hour == -1.0) && (minute == 59.0 || minute == -1.0) && second < 61.0
}

fn is_moment(text: &str) -> bool {
    let at = text.find(['t', 'T', ' ', '\t', '\n']);
    at.is_some_and(|at| is_date(&text[..at]) && is_time(&text[at + 1..]))
}

fn has_format(name: &str, text: &str) -> bool {
    match name {
        "date" => is_date(text),
        "time" => is_time(text),
        "date-time" => is_moment(text),
        "email" => EMAIL.is_match(text),
        "hostname" => text.len() <= 254 && HOST_NAME.is_match(text),
        "ipv4" => text.parse::<Ipv4Addr>().is_ok(),
        "ipv6" => text.parse::<Ipv6Addr>().is_ok(),
        "uri" => ADDRESS.is_match(text),
        "uuid" => UUID.is_match(text),
        _ => true,
    }
}

fn is_type(value: &Value, name: &str) -> bool {
    match name {
        "object" => value.is_object(),
        "array" => value.is_array(),
        "string" => value.is_string(),
        "number" => value.is_number(),
        "integer" => value.as_f64().is_some_and(|number| number.fract() == 0.0),
        "boolean" => value.is_boolean(),
        "null" => value.is_null(),
        _ => true,
    }
}

fn types_of(schema: &Map<String, Value>) -> Vec<&str> {
    let mut types: Vec<&str> = match schema.get("type") {
        Some(Value::String(name)) => vec![name],
        Some(Value::Array(names)) => names.iter().filter_map(Value::as_str).collect(),
        _ => Vec::new(),
    };
    let nullable = schema.get("nullable") == Some(&Value::Bool(true));
    if nullable && !types.is_empty() && !types.contains(&"null") {
        types.push("null");
    }
    types
}

fn same(left: &Value, right: &Value) -> bool {
    match (left, right) {
        (Value::Number(left), Value::Number(right)) => left.as_f64() == right.as_f64(),
        (Value::Array(left), Value::Array(right)) => {
            left.len() == right.len() && left.iter().zip(right).all(|(a, b)| same(a, b))
        }
        (Value::Object(left), Value::Object(right)) => {
            let matches = |(name, value)| right.get(name).is_some_and(|other| same(value, other));
            left.len() == right.len() && left.iter().all(matches)
        }
        _ => left == right,
    }
}

fn escaped(name: &str) -> String {
    name.replace('~', "~0").replace('/', "~1")
}

fn unescaped(part: &str) -> String {
    let mut bytes = Vec::new();
    let mut rest = part.as_bytes();
    while let Some((&first, after)) = rest.split_first() {
        let digits = after.get(..2).filter(|_| first == b'%');
        let digits = digits.and_then(|digits| std::str::from_utf8(digits).ok());
        if let Some(byte) = digits.and_then(|digits| u8::from_str_radix(digits, 16).ok()) {
            bytes.push(byte);
            rest = &after[2..];
        } else {
            bytes.push(first);
            rest = after;
        }
    }
    let text = String::from_utf8_lossy(&bytes);
    text.replace("~1", "/").replace("~0", "~")
}

fn named<'a>(schema: &'a Value, name: &str) -> Option<&'a Value> {
    let known = |field: &str, wanted: &str| schema[field].as_str() == Some(wanted);
    let anchor = name.strip_prefix('#').unwrap_or(name);
    if known("$id", name) || (anchor != name && known("$anchor", anchor)) {
        return Some(schema);
    }
    match schema {
        Value::Object(items) => items.values().find_map(|item| named(item, name)),
        Value::Array(items) => items.iter().find_map(|item| named(item, name)),
        _ => None,
    }
}

fn target<'a>(root: &'a Value, reference: &str) -> Option<&'a Value> {
    let (base, fragment) = reference.split_once('#').unwrap_or((reference, ""));
    let base = if base.is_empty() || root["$id"].as_str() == Some(base) {
        root
    } else if base == META_SCHEMA {
        return Some(&Value::Bool(true));
    } else {
        named(root, base)?
    };
    if fragment.is_empty() {
        return Some(base);
    }
    let Some(path) = fragment.strip_prefix('/') else {
        return named(base, &format!("#{fragment}"));
    };
    path.split('/').try_fold(base, |at, part| {
        let part = unescaped(part);
        match at {
            Value::Array(items) => items.get(part.parse::<usize>().ok()?),
            _ => at.get(&part),
        }
    })
}

const ONE: [&str; 9] = [
    "not",
    "if",
    "then",
    "else",
    "contains",
    "propertyNames",
    "additionalProperties",
    "additionalItems",
    "items",
];
const LISTS: [&str; 4] = ["anyOf", "oneOf", "allOf", "items"];
const NAMED: [&str; 3] = ["properties", "patternProperties", "dependencies"];

fn resolves<'a>(root: &'a Value, schema: &'a Value, seen: &mut HashSet<*const Value>) -> bool {
    let Some(fields) = schema.as_object() else {
        return true;
    };
    if !seen.insert(schema) {
        return true;
    }
    if let Some(reference) = fields.get("$ref").and_then(Value::as_str) {
        match target(root, reference) {
            Some(found) if resolves(root, found, seen) => {}
            _ => return false,
        }
    }
    let one = ONE.iter().filter_map(|name| fields.get(*name));
    let lists = LISTS
        .iter()
        .filter_map(|name| fields.get(*name)?.as_array());
    let maps = NAMED
        .iter()
        .filter_map(|name| fields.get(*name)?.as_object());
    let inner = one
        .chain(lists.flatten())
        .chain(maps.flat_map(Map::values))
        .filter(|item| item.is_object());
    inner
        .collect::<Vec<_>>()
        .into_iter()
        .all(|item| resolves(root, item, seen))
}

fn problem(errors: &mut Vec<String>, at: &str, message: impl AsRef<str>) {
    errors.push(format!("data{at} {}", message.as_ref()));
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum Turn {
    First,
    Number,
    Text,
    List,
    Object,
}

impl Turn {
    const ALL: [Self; 5] = [
        Self::First,
        Self::Number,
        Self::Text,
        Self::List,
        Self::Object,
    ];
}

impl Check<'_> {
    fn passes(&mut self, schema: &Value, value: &Value) -> bool {
        let mut errors = Vec::new();
        self.run(schema, value, "", &mut errors);
        errors.is_empty()
    }

    fn run(&mut self, schema: &Value, value: &Value, at: &str, errors: &mut Vec<String>) {
        if schema == &Value::Bool(false) {
            problem(errors, at, "boolean schema is false");
        }
        let Some(fields) = schema.as_object() else {
            return;
        };
        if self.depth >= MAX_DEPTH {
            return;
        }
        self.depth += 1;
        let types = types_of(fields);
        let wrong = !types.is_empty() && !types.iter().any(|name| is_type(value, name));
        let turn = match types.as_slice() {
            ["number"] if has_any(fields, &NUMBER_WORDS) => Turn::Number,
            ["string"] if has_any(fields, &TEXT_WORDS) => Turn::Text,
            ["array"] if has_any(fields, &LIST_WORDS) => Turn::List,
            ["object"] if has_any(fields, &OBJECT_WORDS) => Turn::Object,
            _ => Turn::First,
        };
        let names = match fields.get("type") {
            Some(Value::String(name)) => name.clone(),
            _ => types.join(","),
        };
        for now in Turn::ALL {
            if now == Turn::Number {
                self.combined(fields, value, at, errors);
            }
            if wrong && now == turn {
                problem(errors, at, format!("must be {names}"));
            }
            match (now, value) {
                (Turn::Number, Value::Number(number)) => {
                    numbers(fields, number.as_f64().unwrap_or(0.0), at, errors);
                }
                (Turn::Text, Value::String(text)) => texts(fields, text, at, errors),
                (Turn::List, Value::Array(items)) => self.items(fields, items, at, errors),
                (Turn::Object, Value::Object(items)) => self.members(fields, items, at, errors),
                _ => {}
            }
        }
        self.depth -= 1;
    }

    fn combined(
        &mut self,
        fields: &Map<String, Value>,
        value: &Value,
        at: &str,
        errors: &mut Vec<String>,
    ) {
        if let Some(reference) = fields.get("$ref").and_then(Value::as_str) {
            if let Some(found) = target(self.root, reference) {
                self.run(found, value, at, errors);
            }
        }
        if fields.get("const").is_some_and(|only| !same(only, value)) {
            problem(errors, at, "must be equal to constant");
        }
        if let Some(allowed) = fields.get("enum").and_then(Value::as_array) {
            if !allowed.iter().any(|item| same(item, value)) {
                problem(errors, at, "must be equal to one of the allowed values");
            }
        }
        if let Some(refused) = fields.get("not") {
            if self.passes(refused, value) {
                problem(errors, at, "must NOT be valid");
            }
        }
        let list = |name: &str| fields.get(name).and_then(Value::as_array);
        if let Some(choices) = list("anyOf") {
            let mut missed = Vec::new();
            let fits = choices.iter().any(|choice| {
                let before = missed.len();
                self.run(choice, value, at, &mut missed);
                missed.len() == before
            });
            if !fits {
                errors.append(&mut missed);
                problem(errors, at, "must match a schema in anyOf");
            }
        }
        if let Some(choices) = list("oneOf") {
            let mut missed = Vec::new();
            let mut fitting = 0;
            for choice in choices {
                let before = missed.len();
                self.run(choice, value, at, &mut missed);
                fitting += usize::from(missed.len() == before);
                if fitting > 1 {
                    break;
                }
            }
            if fitting != 1 {
                errors.append(&mut missed);
                problem(errors, at, "must match exactly one schema in oneOf");
            }
        }
        for part in list("allOf").into_iter().flatten() {
            self.run(part, value, at, errors);
        }
        if let Some(condition) = fields.get("if") {
            let branch = if self.passes(condition, value) {
                "then"
            } else {
                "else"
            };
            if let Some(schema) = fields.get(branch) {
                let before = errors.len();
                self.run(schema, value, at, errors);
                if errors.len() > before {
                    problem(errors, at, format!("must match \"{branch}\" schema"));
                }
            }
        }
    }

    fn items(
        &mut self,
        fields: &Map<String, Value>,
        items: &[Value],
        at: &str,
        errors: &mut Vec<String>,
    ) {
        sizes(
            fields,
            items.len(),
            ["maxItems", "minItems"],
            "items",
            at,
            errors,
        );
        match fields.get("items") {
            Some(Value::Array(schemas)) => {
                let rest = items.get(schemas.len()..).unwrap_or_default();
                match fields.get("additionalItems") {
                    Some(Value::Bool(false)) if !rest.is_empty() => {
                        let message = format!("must NOT have more than {} items", schemas.len());
                        problem(errors, at, message);
                    }
                    Some(schema @ Value::Object(_)) => {
                        for (index, item) in rest.iter().enumerate() {
                            let index = index + schemas.len();
                            self.run(schema, item, &format!("{at}/{index}"), errors);
                        }
                    }
                    _ => {}
                }
                for (index, (schema, item)) in schemas.iter().zip(items).enumerate() {
                    self.run(schema, item, &format!("{at}/{index}"), errors);
                }
            }
            Some(schema) => {
                for (index, item) in items.iter().enumerate() {
                    self.run(schema, item, &format!("{at}/{index}"), errors);
                }
            }
            None => {}
        }
        if let Some(schema) = fields.get("contains") {
            let mut missed = Vec::new();
            let found = items.iter().enumerate().any(|(index, item)| {
                let before = missed.len();
                self.run(schema, item, &format!("{at}/{index}"), &mut missed);
                missed.len() == before
            });
            if !found {
                errors.append(&mut missed);
                problem(errors, at, "must contain at least 1 valid item(s)");
            }
        }
        if fields.get("uniqueItems") == Some(&Value::Bool(true)) {
            let types = fields.get("items").and_then(Value::as_object);
            let types = types.map(types_of).unwrap_or_default();
            let nested = ["array", "object"];
            let simple = !types.is_empty() && !types.iter().any(|name| nested.contains(name));
            let counts = |item: &Value| !simple || types.iter().any(|name| is_type(item, name));
            let equal = |a: usize, b: usize| {
                let (a, b) = (&items[a], &items[b]);
                counts(a) && counts(b) && same(a, b)
            };
            let later = |first: usize| first + 1..items.len();
            let pair = if simple {
                let mut firsts = (0..items.len()).rev();
                firsts.find_map(|first| Some((later(first).find(|at| equal(first, *at))?, first)))
            } else {
                let mut lasts = (0..items.len()).rev();
                lasts.find_map(|last| Some(((0..last).rev().find(|at| equal(last, *at))?, last)))
            };
            if let Some((left, right)) = pair {
                let message = format!(
                    "must NOT have duplicate items (items ## {left} and {right} are identical)"
                );
                problem(errors, at, message);
            }
        }
    }

    fn members(
        &mut self,
        fields: &Map<String, Value>,
        items: &Map<String, Value>,
        at: &str,
        errors: &mut Vec<String>,
    ) {
        let limits = ["maxProperties", "minProperties"];
        sizes(fields, items.len(), limits, "properties", at, errors);
        let needed = fields.get("required").and_then(Value::as_array);
        for name in needed.into_iter().flatten().filter_map(Value::as_str) {
            if !items.contains_key(name) {
                problem(errors, at, format!("must have required property '{name}'"));
            }
        }
        if let Some(schema) = fields.get("propertyNames") {
            for name in items.keys() {
                let before = errors.len();
                self.run(schema, &Value::String(name.clone()), at, errors);
                if errors.len() > before {
                    problem(errors, at, "property name must be valid");
                }
            }
        }
        let members = |name: &str| fields.get(name).and_then(Value::as_object);
        let known = members("properties");
        let patterns = members("patternProperties").into_iter().flatten();
        let patterns: Vec<_> = patterns
            .filter_map(|(source, schema)| Some((Regex::new(source).ok()?, schema)))
            .collect();
        if let Some(extra) = fields.get("additionalProperties") {
            for (name, item) in items {
                let listed = known.is_some_and(|known| known.contains_key(name))
                    || patterns.iter().any(|(pattern, _)| pattern.is_match(name));
                if listed {
                    continue;
                }
                if extra == &Value::Bool(false) {
                    problem(errors, at, "must NOT have additional properties");
                } else {
                    self.run(extra, item, &format!("{at}/{}", escaped(name)), errors);
                }
            }
        }
        self.dependencies(members("dependencies"), items, at, errors);
        for (name, schema) in known.into_iter().flatten() {
            if let Some(item) = items.get(name) {
                self.run(schema, item, &format!("{at}/{}", escaped(name)), errors);
            }
        }
        for (pattern, schema) in patterns {
            for (name, item) in items.iter().filter(|(name, _)| pattern.is_match(name)) {
                self.run(schema, item, &format!("{at}/{}", escaped(name)), errors);
            }
        }
    }

    fn dependencies(
        &mut self,
        rules: Option<&Map<String, Value>>,
        items: &Map<String, Value>,
        at: &str,
        errors: &mut Vec<String>,
    ) {
        let rules = rules.into_iter().flatten();
        let (lists, schemas): (Vec<_>, Vec<_>) = rules.partition(|(_, rule)| rule.is_array());
        for (name, rule) in lists {
            let needed: Vec<&str> = rule
                .as_array()
                .into_iter()
                .flatten()
                .filter_map(Value::as_str)
                .collect();
            if !items.contains_key(name) {
                continue;
            }
            for _ in needed.iter().filter(|needed| !items.contains_key(**needed)) {
                let noun = if needed.len() == 1 {
                    "property"
                } else {
                    "properties"
                };
                let message = format!(
                    "must have {noun} {} when property {name} is present",
                    needed.join(", ")
                );
                problem(errors, at, message);
            }
        }
        for (name, rule) in schemas {
            if items.contains_key(name) {
                self.run(rule, &Value::Object(items.clone()), at, errors);
            }
        }
    }
}

const NUMBER_WORDS: [&str; 6] = [
    "maximum",
    "minimum",
    "exclusiveMaximum",
    "exclusiveMinimum",
    "multipleOf",
    "format",
];
const TEXT_WORDS: [&str; 4] = ["maxLength", "minLength", "pattern", "format"];
const LIST_WORDS: [&str; 6] = [
    "maxItems",
    "minItems",
    "uniqueItems",
    "additionalItems",
    "items",
    "contains",
];
const OBJECT_WORDS: [&str; 8] = [
    "maxProperties",
    "minProperties",
    "required",
    "propertyNames",
    "additionalProperties",
    "dependencies",
    "properties",
    "patternProperties",
];

fn has_any(fields: &Map<String, Value>, words: &[&str]) -> bool {
    words.iter().any(|word| fields.contains_key(*word))
}

fn numbers(fields: &Map<String, Value>, number: f64, at: &str, errors: &mut Vec<String>) {
    type Rule = (&'static str, &'static str, fn(f64, f64) -> bool);
    const RULES: [Rule; 4] = [
        ("maximum", "<=", |number, limit| number <= limit),
        ("minimum", ">=", |number, limit| number >= limit),
        ("exclusiveMaximum", "<", |number, limit| number < limit),
        ("exclusiveMinimum", ">", |number, limit| number > limit),
    ];
    for (name, sign, fits) in RULES {
        if let Some(limit) = fields.get(name).and_then(Value::as_f64) {
            if !fits(number, limit) {
                problem(errors, at, format!("must be {sign} {}", js_number(limit)));
            }
        }
    }
    if let Some(step) = fields.get("multipleOf").and_then(Value::as_f64) {
        let times = number / step;
        if step == 0.0 || times.fract() != 0.0 {
            problem(
                errors,
                at,
                format!("must be multiple of {}", js_number(step)),
            );
        }
    }
}

fn texts(fields: &Map<String, Value>, text: &str, at: &str, errors: &mut Vec<String>) {
    let limits = ["maxLength", "minLength"];
    sizes(fields, code_points(text), limits, "characters", at, errors);
    if let Some(source) = fields.get("pattern").and_then(Value::as_str) {
        if Regex::new(source).is_ok_and(|pattern| !pattern.is_match(text)) {
            problem(errors, at, format!("must match pattern \"{source}\""));
        }
    }
    if let Some(name) = fields.get("format").and_then(Value::as_str) {
        if !has_format(name, text) {
            problem(errors, at, format!("must match format \"{name}\""));
        }
    }
}

fn sizes(
    fields: &Map<String, Value>,
    size: usize,
    [most, least]: [&str; 2],
    noun: &str,
    at: &str,
    errors: &mut Vec<String>,
) {
    let size = size as f64;
    let limit = |name: &str| fields.get(name).and_then(Value::as_f64);
    if let Some(limit) = limit(most).filter(|limit| size > *limit) {
        let limit = js_number(limit);
        problem(
            errors,
            at,
            format!("must NOT have more than {limit} {noun}"),
        );
    }
    if let Some(limit) = limit(least).filter(|limit| size < *limit) {
        let limit = js_number(limit);
        problem(
            errors,
            at,
            format!("must NOT have fewer than {limit} {noun}"),
        );
    }
}

impl Schema {
    pub fn new(root: Value) -> Option<Self> {
        resolves(&root, &root, &mut HashSet::new()).then_some(Self { root })
    }

    pub fn check(&self, value: &Value) -> Result<(), String> {
        let mut errors = Vec::new();
        let mut check = Check {
            root: &self.root,
            depth: 0,
        };
        check.run(&self.root, value, "", &mut errors);
        if errors.is_empty() {
            return Ok(());
        }
        Err(errors.join(", "))
    }
}
