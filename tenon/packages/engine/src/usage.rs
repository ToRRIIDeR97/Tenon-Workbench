use std::borrow::Cow;
use std::cmp::Ordering;

use std::hash::{BuildHasherDefault, Hasher};

use serde::Deserialize;

use crate::collate::compare_str;
use crate::json::{js_number, write_string};

pub const BUILT_IN: &str = "opencode";
pub const THREAD_LIMIT: usize = 12;
pub const SUBAGENT_LIMIT: usize = 12;
const MAX_TIME: f64 = 8.64e15;

#[derive(Clone, Copy, Default, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Tokens {
    pub input: f64,
    pub output: f64,
    pub reasoning: f64,
    pub cache_read: f64,
    pub cache_write: f64,
}

impl Tokens {
    fn sum(&self) -> f64 {
        self.input + self.output + self.reasoning + self.cache_read + self.cache_write
    }

    fn add(&mut self, other: &Tokens) {
        self.input += other.input;
        self.output += other.output;
        self.reasoning += other.reasoning;
        self.cache_read += other.cache_read;
        self.cache_write += other.cache_write;
    }
}

#[derive(Deserialize)]
pub struct Call<'a> {
    #[serde(borrow)]
    pub name: Option<Cow<'a, str>>,
    #[serde(borrow)]
    pub description: Option<Cow<'a, str>>,
    pub usage: Option<Tokens>,
    #[serde(borrow)]
    pub source: Option<Cow<'a, str>>,
}

#[derive(Deserialize)]
pub struct Row<'a> {
    #[serde(borrow)]
    pub session: Cow<'a, str>,
    pub at: f64,
    #[serde(borrow)]
    pub harness: Cow<'a, str>,
    #[serde(borrow)]
    pub model: Option<Cow<'a, str>>,
    pub tokens: Option<Tokens>,
    pub cost: f64,
    #[serde(default, borrow)]
    pub subagents: Vec<Call<'a>>,
}

#[derive(Deserialize)]
pub struct Session<'a> {
    #[serde(borrow)]
    pub id: Cow<'a, str>,
    #[serde(borrow)]
    pub title: Cow<'a, str>,
    #[serde(borrow)]
    pub directory: Cow<'a, str>,
    #[serde(borrow)]
    pub parent: Option<Cow<'a, str>>,
}

#[derive(Deserialize)]
pub struct Available<'a> {
    #[serde(borrow)]
    pub harness: Cow<'a, str>,
    #[serde(borrow)]
    pub models: Vec<Cow<'a, str>>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Input<'a> {
    #[serde(borrow)]
    pub rows: Vec<Row<'a>>,
    #[serde(borrow)]
    pub sessions: Vec<Session<'a>>,
    pub since: f64,
    pub offset_minutes: f64,
    pub limit: Option<usize>,
    #[serde(borrow)]
    pub sort: Option<Cow<'a, str>>,
    #[serde(borrow)]
    pub available: Option<Vec<Available<'a>>>,
}

#[derive(Default)]
struct Fnv(u64);

impl Hasher for Fnv {
    fn finish(&self) -> u64 {
        self.0
    }

    fn write(&mut self, bytes: &[u8]) {
        let mut hash = if self.0 == 0 {
            0xcbf2_9ce4_8422_2325
        } else {
            self.0
        };
        for byte in bytes {
            hash ^= u64::from(*byte);
            hash = hash.wrapping_mul(0x0100_0000_01b3);
        }
        self.0 = hash;
    }
}

type HashMap<K, V> = std::collections::HashMap<K, V, BuildHasherDefault<Fnv>>;

#[derive(Debug)]
pub struct InvalidTime;

struct Subagent<'a> {
    name: &'a str,
    description: Option<&'a str>,
    total: f64,
    source: &'a str,
    session: Option<&'a str>,
}

struct Counts<'a> {
    order: Vec<(&'a str, f64)>,
    index: HashMap<&'a str, usize>,
}

impl<'a> Counts<'a> {
    fn new() -> Self {
        Counts {
            order: Vec::new(),
            index: HashMap::default(),
        }
    }

    fn add(&mut self, key: &'a str, amount: f64) {
        match self.index.get(key) {
            Some(&at) => self.order[at].1 += amount,
            None => {
                self.index.insert(key, self.order.len());
                self.order.push((key, amount));
            }
        }
    }

    fn heaviest(&self) -> Option<&'a str> {
        let mut best: Option<&(&'a str, f64)> = None;
        for entry in &self.order {
            if best.is_none_or(|current| entry.1 > current.1) {
                best = Some(entry);
            }
        }
        best.map(|entry| entry.0)
    }
}

struct Thread<'a> {
    id: &'a str,
    main: f64,
    cost: f64,
    at: f64,
    harness: Counts<'a>,
    model: Counts<'a>,
    subagents: Vec<Subagent<'a>>,
    unreported: f64,
}

struct Harness<'a> {
    name: &'a str,
    models: Vec<&'a str>,
    total: f64,
    subagents: f64,
    unreported: f64,
    cost: f64,
}

struct Summary<'a> {
    id: &'a str,
    title: &'a str,
    directory: &'a str,
    harness: &'a str,
    model: Option<&'a str>,
    total: f64,
    main: f64,
    cost: f64,
    at: f64,
    subagents: Vec<Subagent<'a>>,
    count: usize,
    unreported: f64,
}

fn units(left: &str, right: &str) -> Ordering {
    left.encode_utf16().cmp(right.encode_utf16())
}

fn sorted_set<'a>(values: &[&'a str]) -> Vec<&'a str> {
    let mut out = values.to_vec();
    out.sort_by(|a, b| units(a, b));
    out
}

fn add_unique<'a>(list: &mut Vec<&'a str>, value: &'a str) {
    if !list.contains(&value) {
        list.push(value);
    }
}

fn days_to_civil(days: i64) -> (i64, u32, u32) {
    let z = days + 719_468;
    let era = z.div_euclid(146_097);
    let doe = z.rem_euclid(146_097);
    let yoe = (doe - doe / 1460 + doe / 36_524 - doe / 146_096) / 365;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let day = (doy - (153 * mp + 2) / 5 + 1) as u32;
    let month = if mp < 10 { mp + 3 } else { mp - 9 } as u32;
    let year = yoe + era * 400 + i64::from(month <= 2);
    (year, month, day)
}

fn day_number(at: f64, offset_minutes: f64) -> Result<i64, InvalidTime> {
    let time = at - offset_minutes * 60_000.0;
    if !time.is_finite() || time.abs() > MAX_TIME {
        return Err(InvalidTime);
    }
    Ok((time.trunc() as i64).div_euclid(86_400_000))
}

fn day_key(days: i64) -> String {
    let (year, month, day) = days_to_civil(days);
    let iso = if (0..=9999).contains(&year) {
        format!("{year:04}-{month:02}-{day:02}")
    } else {
        let sign = if year < 0 { '-' } else { '+' };
        format!("{sign}{:06}-{month:02}-{day:02}", year.abs())
    };
    iso.chars().take(10).collect()
}

pub fn day_of(at: f64, offset_minutes: f64) -> Result<String, InvalidTime> {
    day_number(at, offset_minutes).map(day_key)
}

fn present<'a>(value: &'a Option<Cow<'a, str>>) -> Option<&'a str> {
    value.as_deref().filter(|text| !text.is_empty())
}

pub fn available<'a>(rows: &'a [Row<'a>]) -> Vec<(&'a str, Vec<&'a str>)> {
    let mut found: Vec<(&'a str, Vec<&'a str>)> = Vec::new();
    let mut index: HashMap<&'a str, usize> = HashMap::default();
    for row in rows {
        let harness: &str = &row.harness;
        let at = *index.entry(harness).or_insert_with(|| {
            found.push((harness, Vec::new()));
            found.len() - 1
        });
        if let Some(model) = present(&row.model) {
            add_unique(&mut found[at].1, model);
        }
    }
    let mut out: Vec<(&'a str, Vec<&'a str>)> = found
        .into_iter()
        .map(|(harness, models)| (harness, sorted_set(&models)))
        .collect();
    out.sort_by(|a, b| compare_str(a.0, b.0));
    out
}

fn diff(left: f64, right: f64) -> Ordering {
    let value = left - right;
    if value > 0.0 {
        Ordering::Greater
    } else if value < 0.0 {
        Ordering::Less
    } else {
        Ordering::Equal
    }
}

pub fn summarize<'a>(input: &'a Input<'a>) -> Result<String, InvalidTime> {
    let sessions: HashMap<&'a str, &'a Session<'a>> = input
        .sessions
        .iter()
        .map(|session| (&*session.id, session))
        .collect();
    let mut roots: HashMap<&'a str, &'a str> = HashMap::default();
    let mut root_of = |id: &'a str| -> &'a str {
        if let Some(root) = roots.get(id) {
            return root;
        }
        let mut seen: Vec<&'a str> = Vec::new();
        let mut current = id;
        let root = loop {
            if seen.contains(&current) {
                break current;
            }
            seen.push(current);
            match sessions
                .get(current)
                .and_then(|session| present(&session.parent))
            {
                Some(parent) if sessions.contains_key(parent) => current = parent,
                _ => break current,
            }
        };
        roots.insert(id, root);
        root
    };

    let mut totals = Tokens::default();
    let mut cost = 0.0;
    let mut days: Vec<(String, f64, f64)> = Vec::new();
    let mut day_index: HashMap<String, usize> = HashMap::default();
    let mut day_numbers: HashMap<i64, usize> = HashMap::default();
    let mut harnesses: Vec<Harness<'a>> = Vec::new();
    let mut harness_index: HashMap<&'a str, usize> = HashMap::default();
    let mut threads: Vec<Thread<'a>> = Vec::new();
    let mut thread_index: HashMap<&'a str, usize> = HashMap::default();
    let mut children: Vec<(&'a str, &'a str, f64)> = Vec::new();
    let mut child_index: HashMap<&'a str, usize> = HashMap::default();

    let mut add_day = |at: f64, tokens: &Tokens| -> Result<(), InvalidTime> {
        let number = day_number(at, input.offset_minutes)?;
        let slot = match day_numbers.get(&number) {
            Some(&slot) => slot,
            None => {
                let key = day_key(number);
                let slot = match day_index.get(&key) {
                    Some(&slot) => slot,
                    None => {
                        day_index.insert(key.clone(), days.len());
                        days.push((key, 0.0, 0.0));
                        days.len() - 1
                    }
                };
                day_numbers.insert(number, slot);
                slot
            }
        };
        days[slot].2 += tokens.cache_read;
        days[slot].1 += tokens.sum() - tokens.cache_read;
        Ok(())
    };

    for row in &input.rows {
        let session: &'a str = &row.session;
        let name: &'a str = &row.harness;
        let model = present(&row.model);
        let root = root_of(session);
        let child = root != session;
        let h = match harness_index.get(name) {
            Some(&h) => h,
            None => {
                harness_index.insert(name, harnesses.len());
                harnesses.push(Harness {
                    name,
                    models: Vec::new(),
                    total: 0.0,
                    subagents: 0.0,
                    unreported: 0.0,
                    cost: 0.0,
                });
                harnesses.len() - 1
            }
        };
        if let Some(model) = model {
            add_unique(&mut harnesses[h].models, model);
        }
        let t = match thread_index.get(root) {
            Some(&t) => t,
            None => {
                thread_index.insert(root, threads.len());
                threads.push(Thread {
                    id: root,
                    main: 0.0,
                    cost: 0.0,
                    at: 0.0,
                    harness: Counts::new(),
                    model: Counts::new(),
                    subagents: Vec::new(),
                    unreported: 0.0,
                });
                threads.len() - 1
            }
        };
        let thread = &mut threads[t];
        if row.at > thread.at || row.at.is_nan() {
            thread.at = row.at;
        }
        thread.cost += row.cost;
        harnesses[h].cost += row.cost;
        cost += row.cost;

        if let Some(tokens) = &row.tokens {
            let amount = tokens.sum();
            totals.add(tokens);
            add_day(row.at, tokens)?;
            harnesses[h].total += amount;
            if child {
                harnesses[h].subagents += amount;
                let c = match child_index.get(session) {
                    Some(&c) => c,
                    None => {
                        child_index.insert(session, children.len());
                        children.push((session, root, 0.0));
                        children.len() - 1
                    }
                };
                children[c].2 += amount;
            } else {
                thread.main += amount;
                thread.harness.add(name, amount);
                if let Some(model) = model {
                    thread.model.add(model, amount);
                }
            }
        }

        for call in &row.subagents {
            let Some(usage) = &call.usage else {
                harnesses[h].unreported += 1.0;
                threads[t].unreported += 1.0;
                continue;
            };
            let amount = usage.sum();
            totals.add(usage);
            add_day(row.at, usage)?;
            harnesses[h].total += amount;
            harnesses[h].subagents += amount;
            threads[t].subagents.push(Subagent {
                name: call.name.as_deref().unwrap_or("subagent"),
                description: present(&call.description),
                total: amount,
                source: call.source.as_deref().unwrap_or("harness"),
                session: None,
            });
        }
    }

    for (id, root, total) in children {
        let Some(&t) = thread_index.get(root) else {
            continue;
        };
        let title = sessions
            .get(id)
            .map(|session| &*session.title)
            .filter(|title| !title.is_empty())
            .unwrap_or("Thread");
        threads[t].subagents.push(Subagent {
            name: title,
            description: None,
            total,
            source: "thread",
            session: Some(id),
        });
    }

    let sort = input.sort.as_deref().unwrap_or("tokens");
    let key = |summary: &Summary| match sort {
        "cost" => summary.cost,
        "recent" => summary.at,
        _ => summary.total,
    };
    let mut heaviest: Vec<Summary<'a>> = threads
        .into_iter()
        .map(|thread| {
            let mut subagents = thread.subagents;
            subagents.sort_by(|a, b| diff(b.total, a.total));
            let sub_total = subagents.iter().fold(0.0, |total, item| total + item.total);
            let info = sessions.get(thread.id);
            let count = subagents.len();
            subagents.truncate(SUBAGENT_LIMIT);
            Summary {
                id: thread.id,
                title: info.map(|info| &*info.title).unwrap_or(""),
                directory: info.map(|info| &*info.directory).unwrap_or(""),
                harness: thread.harness.heaviest().unwrap_or(BUILT_IN),
                model: thread.model.heaviest(),
                total: thread.main + sub_total,
                main: thread.main,
                cost: thread.cost,
                at: thread.at,
                subagents,
                count,
                unreported: thread.unreported,
            }
        })
        .filter(|summary| summary.total > 0.0)
        .collect();
    heaviest.sort_by(|a, b| diff(key(b), key(a)).then_with(|| diff(b.total, a.total)));

    days.sort_by(|a, b| compare_str(&a.0, &b.0));
    let mut kept: Vec<Harness<'a>> = harnesses
        .into_iter()
        .filter(|item| item.total > 0.0 || item.unreported > 0.0)
        .collect();
    kept.sort_by(|a, b| diff(b.total, a.total));

    let options: Vec<(&'a str, Vec<&'a str>)> = match &input.available {
        Some(list) => list
            .iter()
            .map(|item| {
                (
                    &*item.harness,
                    item.models.iter().map(|model| &**model).collect(),
                )
            })
            .collect(),
        None => available(&input.rows),
    };

    let mut out = Vec::with_capacity(4096);
    let num = |out: &mut Vec<u8>, value: f64| out.extend_from_slice(js_number(value).as_bytes());
    let strings = |out: &mut Vec<u8>, list: &[&str]| {
        out.push(b'[');
        for (index, item) in list.iter().enumerate() {
            if index > 0 {
                out.push(b',');
            }
            write_string(out, item);
        }
        out.push(b']');
    };
    out.extend_from_slice(b"{\"since\":");
    num(&mut out, input.since);
    out.extend_from_slice(b",\"totals\":{\"input\":");
    num(&mut out, totals.input);
    out.extend_from_slice(b",\"output\":");
    num(&mut out, totals.output);
    out.extend_from_slice(b",\"reasoning\":");
    num(&mut out, totals.reasoning);
    out.extend_from_slice(b",\"cacheRead\":");
    num(&mut out, totals.cache_read);
    out.extend_from_slice(b",\"cacheWrite\":");
    num(&mut out, totals.cache_write);
    out.extend_from_slice(b"},\"cost\":");
    num(&mut out, cost);
    out.extend_from_slice(b",\"threads\":");
    num(&mut out, heaviest.len() as f64);
    out.extend_from_slice(b",\"days\":[");
    for (index, (day, fresh, cached)) in days.iter().enumerate() {
        if index > 0 {
            out.push(b',');
        }
        out.extend_from_slice(b"{\"day\":");
        write_string(&mut out, day);
        out.extend_from_slice(b",\"fresh\":");
        num(&mut out, *fresh);
        out.extend_from_slice(b",\"cached\":");
        num(&mut out, *cached);
        out.push(b'}');
    }
    out.extend_from_slice(b"],\"harnesses\":[");
    for (index, item) in kept.iter().enumerate() {
        if index > 0 {
            out.push(b',');
        }
        out.extend_from_slice(b"{\"harness\":");
        write_string(&mut out, item.name);
        out.extend_from_slice(b",\"models\":");
        strings(&mut out, &sorted_set(&item.models));
        out.extend_from_slice(b",\"total\":");
        num(&mut out, item.total);
        out.extend_from_slice(b",\"subagents\":");
        num(&mut out, item.subagents);
        out.extend_from_slice(b",\"unreported\":");
        num(&mut out, item.unreported);
        out.extend_from_slice(b",\"cost\":");
        num(&mut out, item.cost);
        out.push(b'}');
    }
    out.extend_from_slice(b"],\"heaviest\":[");
    for (index, thread) in heaviest
        .iter()
        .take(input.limit.unwrap_or(THREAD_LIMIT))
        .enumerate()
    {
        if index > 0 {
            out.push(b',');
        }
        out.extend_from_slice(b"{\"id\":");
        write_string(&mut out, thread.id);
        out.extend_from_slice(b",\"title\":");
        write_string(&mut out, thread.title);
        out.extend_from_slice(b",\"directory\":");
        write_string(&mut out, thread.directory);
        out.extend_from_slice(b",\"harness\":");
        write_string(&mut out, thread.harness);
        if let Some(model) = thread.model {
            out.extend_from_slice(b",\"model\":");
            write_string(&mut out, model);
        }
        out.extend_from_slice(b",\"total\":");
        num(&mut out, thread.total);
        out.extend_from_slice(b",\"main\":");
        num(&mut out, thread.main);
        out.extend_from_slice(b",\"cost\":");
        num(&mut out, thread.cost);
        out.extend_from_slice(b",\"at\":");
        num(&mut out, thread.at);
        out.extend_from_slice(b",\"subagents\":[");
        for (index, item) in thread.subagents.iter().enumerate() {
            if index > 0 {
                out.push(b',');
            }
            out.extend_from_slice(b"{\"name\":");
            write_string(&mut out, item.name);
            if let Some(description) = item.description {
                out.extend_from_slice(b",\"description\":");
                write_string(&mut out, description);
            }
            out.extend_from_slice(b",\"total\":");
            num(&mut out, item.total);
            out.extend_from_slice(b",\"source\":");
            write_string(&mut out, item.source);
            if let Some(session) = item.session {
                out.extend_from_slice(b",\"sessionID\":");
                write_string(&mut out, session);
            }
            out.push(b'}');
        }
        out.extend_from_slice(b"],\"subagentCount\":");
        num(&mut out, thread.count as f64);
        out.extend_from_slice(b",\"unreported\":");
        num(&mut out, thread.unreported);
        out.push(b'}');
    }
    out.extend_from_slice(b"],\"available\":[");
    for (index, (harness, models)) in options.iter().enumerate() {
        if index > 0 {
            out.push(b',');
        }
        out.extend_from_slice(b"{\"harness\":");
        write_string(&mut out, harness);
        out.extend_from_slice(b",\"models\":");
        strings(&mut out, models);
        out.push(b'}');
    }
    out.extend_from_slice(b"]}");
    Ok(String::from_utf8(out).unwrap_or_default())
}

pub fn summarize_json(input: &str) -> Result<String, String> {
    let input: Input = serde_json::from_str(input).map_err(|error| error.to_string())?;
    summarize(&input).map_err(|_| "Invalid time value".to_string())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn days_follow_javascript_iso_dates() {
        assert_eq!(day_of(0.0, 0.0).unwrap(), "1970-01-01");
        assert_eq!(day_of(1_764_000_000_000.0, 0.0).unwrap(), "2025-11-24");
        assert_eq!(day_of(1_764_000_000_000.0, 600.0).unwrap(), "2025-11-24");
        assert_eq!(day_of(-1.0, 0.0).unwrap(), "1969-12-31");
        assert_eq!(day_of(8.64e15, 0.0).unwrap(), "+275760-09");
        assert_eq!(day_of(-8.64e15, 0.0).unwrap(), "-271821-04");
        assert!(day_of(8.64e15 + 1.0, 0.0).is_err());
        assert!(day_of(f64::NAN, 0.0).is_err());
    }

    #[test]
    fn summarizes_threads_and_children() {
        let input: Input = serde_json::from_str(
            r#"{"rows":[
                {"session":"a","at":1000,"harness":"x","model":"m","tokens":{"input":5,"output":1,"reasoning":0,"cacheRead":2,"cacheWrite":0},"cost":0.5,"subagents":[{"name":"s","usage":{"input":3,"output":0,"reasoning":0,"cacheRead":0,"cacheWrite":0}},{}]},
                {"session":"b","at":2000,"harness":"x","tokens":{"input":4,"output":0,"reasoning":0,"cacheRead":0,"cacheWrite":0},"cost":0,"subagents":[]}
            ],"sessions":[{"id":"a","title":"A","directory":"/a"},{"id":"b","title":"","directory":"/a","parent":"a"}],
            "since":0,"offsetMinutes":0}"#,
        )
        .unwrap();
        let out: serde_json::Value = serde_json::from_str(&summarize(&input).unwrap()).unwrap();
        assert_eq!(out["threads"], 1);
        assert_eq!(out["heaviest"][0]["total"], 15);
        assert_eq!(out["heaviest"][0]["subagents"][0]["name"], "Thread");
        assert_eq!(out["heaviest"][0]["unreported"], 1);
        assert_eq!(out["harnesses"][0]["subagents"], 7);
        assert_eq!(out["available"][0]["models"][0], "m");
    }
}
