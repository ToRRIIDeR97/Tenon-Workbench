use std::borrow::Cow;
use std::collections::HashSet;
use std::fmt;

use serde::de::{Deserializer, IgnoredAny, MapAccess, SeqAccess, Visitor};

use crate::json::{
    code_points, opt, parse_list, req, utf16_len, write_record_compact, write_record_pretty,
    write_slot, write_string, Field, Kind, List, ListShape, Record, Shape, Slot,
};
use crate::knowledge::vault_index::find;
use crate::knowledge::wiki_links::{lowercase, snippet};
use crate::time::{is_clock, is_date_shape, is_real_date, parses_as_date};

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Invalid(pub &'static str);

const SOURCE: Kind = Kind::Lit(&["local", "google"]);
const SYNC_STATE: Kind = Kind::Lit(&[
    "local", "pending", "synced", "offline", "stale", "conflict", "failed",
]);
const OUTBOX_KIND: Kind = Kind::Lit(&["create", "update", "delete"]);
const LIMIT: usize = 5_000;

const EVENT: &[Field] = &[
    req("id", Kind::Str),
    req("title", Kind::Str),
    req("date", Kind::Str),
    opt("endDate", Kind::Str),
    opt("start", Kind::Str),
    opt("end", Kind::Str),
    opt("details", Kind::Str),
    opt("projectId", Kind::Str),
    opt("accountId", Kind::Str),
    opt("providerId", Kind::Str),
    opt("calendarId", Kind::Str),
    opt("etag", Kind::Str),
    opt("timezone", Kind::Str),
    opt("allDay", Kind::Bool),
    opt("recurringSeriesId", Kind::Str),
    opt("participantCount", Kind::Num),
    opt("outboxKind", OUTBOX_KIND),
    opt("outboxKey", Kind::Str),
    req("source", SOURCE),
    req("syncState", SYNC_STATE),
];

const TASK: &[Field] = &[
    req("id", Kind::Str),
    req("title", Kind::Str),
    opt("notes", Kind::Str),
    opt("projectId", Kind::Str),
    opt("dueDate", Kind::Str),
    opt("scheduledDate", Kind::Str),
    opt("start", Kind::Str),
    opt("end", Kind::Str),
    opt("completedAt", Kind::Str),
    opt("accountId", Kind::Str),
    opt("providerId", Kind::Str),
    opt("taskListId", Kind::Str),
    opt("taskListTitle", Kind::Str),
    opt("etag", Kind::Str),
    opt("outboxKind", OUTBOX_KIND),
    opt("outboxKey", Kind::Str),
    req("createdAt", Kind::Str),
    req("updatedAt", Kind::Str),
    req("source", SOURCE),
    req("syncState", SYNC_STATE),
];

const ID: usize = 0;
const TITLE: usize = 1;
const SOURCE_AT: usize = 18;
const SYNC_AT: usize = 19;

mod event {
    pub const DATE: usize = 2;
    pub const END_DATE: usize = 3;
    pub const START: usize = 4;
    pub const END: usize = 5;
    pub const DETAILS: usize = 6;
    pub const PROJECT: usize = 7;
    pub const ACCOUNT: usize = 8;
    pub const PROVIDER: usize = 9;
    pub const CALENDAR: usize = 10;
    pub const ALL_DAY: usize = 13;
    pub const PARTICIPANTS: usize = 15;
    pub const OUTBOX_KIND: usize = 16;
    pub const OUTBOX_KEY: usize = 17;
}

mod task {
    pub const NOTES: usize = 2;
    pub const PROJECT: usize = 3;
    pub const DUE: usize = 4;
    pub const SCHEDULED: usize = 5;
    pub const START: usize = 6;
    pub const END: usize = 7;
    pub const COMPLETED: usize = 8;
    pub const ACCOUNT: usize = 9;
    pub const PROVIDER: usize = 10;
    pub const LIST: usize = 11;
    pub const LIST_TITLE: usize = 12;
    pub const ETAG: usize = 13;
    pub const OUTBOX_KIND: usize = 14;
    pub const OUTBOX_KEY: usize = 15;
    pub const CREATED: usize = 16;
    pub const UPDATED: usize = 17;
}

fn project_id(value: &str) -> bool {
    value.len() > 8
        && value.as_bytes()[..8].eq_ignore_ascii_case(b"project_")
        && value.as_bytes()[8..].iter().all(u8::is_ascii_alphanumeric)
}

fn account_id(value: &str) -> bool {
    let length = utf16_len(value);
    length > 0 && length <= 128
}

fn whole_non_negative(slot: &Slot) -> bool {
    slot.number()
        .is_some_and(|number| number.is_finite() && number.fract() == 0.0 && number >= 0.0)
}

#[derive(Default)]
struct Document<'a> {
    object: bool,
    version: Slot<'a>,
    revision: Slot<'a>,
    events: List<'a>,
    tasks: List<'a>,
}

struct DocumentVisitor;

impl<'de> Visitor<'de> for DocumentVisitor {
    type Value = Option<Document<'de>>;

    fn expecting(&self, formatter: &mut fmt::Formatter) -> fmt::Result {
        formatter.write_str("a JSON value")
    }

    fn visit_bool<E>(self, _: bool) -> Result<Self::Value, E> {
        Ok(None)
    }

    fn visit_i64<E>(self, _: i64) -> Result<Self::Value, E> {
        Ok(None)
    }

    fn visit_u64<E>(self, _: u64) -> Result<Self::Value, E> {
        Ok(None)
    }

    fn visit_f64<E>(self, _: f64) -> Result<Self::Value, E> {
        Ok(None)
    }

    fn visit_str<E>(self, _: &str) -> Result<Self::Value, E> {
        Ok(None)
    }

    fn visit_unit<E>(self) -> Result<Self::Value, E> {
        Ok(None)
    }

    fn visit_seq<A: SeqAccess<'de>>(self, mut seq: A) -> Result<Self::Value, A::Error> {
        while seq.next_element::<IgnoredAny>()?.is_some() {}
        Ok(Some(Document {
            object: true,
            ..Document::default()
        }))
    }

    fn visit_map<A: MapAccess<'de>>(self, mut map: A) -> Result<Self::Value, A::Error> {
        let mut document = Document {
            object: true,
            ..Document::default()
        };
        while let Some(key) = map.next_key::<Cow<'de, str>>()? {
            match key.as_ref() {
                "version" => document.version = map.next_value()?,
                "revision" => document.revision = map.next_value()?,
                "events" => {
                    document.events = map.next_value_seed(ListShape(Shape {
                        fields: EVENT,
                        keep: false,
                    }))?
                }
                "tasks" => {
                    document.tasks = map.next_value_seed(ListShape(Shape {
                        fields: TASK,
                        keep: false,
                    }))?
                }
                _ => {
                    map.next_value::<IgnoredAny>()?;
                }
            }
        }
        Ok(Some(document))
    }
}

fn parse_document(source: &str) -> Result<Option<Document<'_>>, serde_json::Error> {
    let mut deserializer = serde_json::Deserializer::from_str(source);
    let document = deserializer.deserialize_any(DocumentVisitor)?;
    deserializer.end()?;
    Ok(document)
}

fn snapshot(revision: &str, events: &[&Record], tasks: &[&Record], pretty: bool) -> String {
    let mut out = Vec::with_capacity(256 + (events.len() + tasks.len()) * 320);
    if pretty {
        out.extend_from_slice(b"{\n  \"version\": 2,\n  \"revision\": ");
    } else {
        out.extend_from_slice(b"{\"version\":2,\"revision\":");
    }
    write_string(&mut out, revision);
    for (name, records, fields) in [("events", events, EVENT), ("tasks", tasks, TASK)] {
        out.extend_from_slice(if pretty { b",\n  " } else { b"," });
        write_string(&mut out, name);
        out.extend_from_slice(if pretty { b": [" } else { b":[" });
        for (index, record) in records.iter().enumerate() {
            if index > 0 {
                out.push(b',');
            }
            if pretty {
                out.extend_from_slice(b"\n    ");
                write_record_pretty(&mut out, record, fields, 4);
            } else {
                write_record_compact(&mut out, record, fields);
            }
        }
        if pretty && !records.is_empty() {
            out.extend_from_slice(b"\n  ");
        }
        out.push(b']');
    }
    out.extend_from_slice(if pretty { b"\n}\n" } else { b"}" });
    String::from_utf8(out).unwrap_or_default()
}

fn decoded<'a>(
    record: Option<Record<'a>>,
    fields: &[Field],
    reason: &'static str,
) -> Result<Record<'a>, Invalid> {
    record
        .filter(|record| record.conforms(fields))
        .ok_or(Invalid(reason))
}

pub struct Parsed<'a> {
    pub revision: Cow<'a, str>,
    pub events: Vec<Record<'a>>,
    pub tasks: Vec<Record<'a>>,
}

impl Parsed<'_> {
    pub fn render(&self, pretty: bool) -> String {
        let events: Vec<&Record> = self.events.iter().collect();
        let tasks: Vec<&Record> = self.tasks.iter().collect();
        snapshot(&self.revision, &events, &tasks, pretty)
    }

    pub fn project_timeline(&self, id: &str, revision: &str) -> String {
        let events: Vec<&Record> = self
            .events
            .iter()
            .filter(|record| record.get(event::PROJECT).text() == Some(id))
            .collect();
        let tasks: Vec<&Record> = self
            .tasks
            .iter()
            .filter(|record| record.get(task::PROJECT).text() == Some(id))
            .collect();
        snapshot(revision, &events, &tasks, true)
    }

    pub fn search(&self, needle: &str, limit: usize) -> String {
        let needle: Vec<u16> = needle.encode_utf16().collect();
        let deleted = |record: &&Record, at: usize| record.get(at).text() == Some("delete");
        let hit = |record: &Record, fields: [usize; 2]| {
            fields.iter().find_map(|at| {
                let text: Vec<u16> = record.get(*at).text()?.encode_utf16().collect();
                let index = find(&lowercase(&text), &needle)?;
                Some(String::from_utf16_lossy(&snippet(
                    &text,
                    index as i64,
                    needle.len() as i64,
                    60,
                )))
            })
        };
        let mut out = b"{\"events\":[".to_vec();
        let events = self
            .events
            .iter()
            .filter(|record| !deleted(record, event::OUTBOX_KIND))
            .filter_map(|record| Some((record, hit(record, [TITLE, event::DETAILS])?)))
            .take(limit);
        for (index, (record, found)) in events.enumerate() {
            if index > 0 {
                out.push(b',');
            }
            out.extend_from_slice(b"{\"id\":");
            write_slot(&mut out, record.get(ID));
            out.extend_from_slice(b",\"title\":");
            write_slot(&mut out, record.get(TITLE));
            out.extend_from_slice(b",\"date\":");
            write_slot(&mut out, record.get(event::DATE));
            out.extend_from_slice(b",\"snippet\":");
            write_string(&mut out, &found);
            out.push(b'}');
        }
        out.extend_from_slice(b"],\"tasks\":[");
        let tasks = self
            .tasks
            .iter()
            .filter(|record| !deleted(record, task::OUTBOX_KIND))
            .filter_map(|record| Some((record, hit(record, [TITLE, task::NOTES])?)))
            .take(limit);
        for (index, (record, found)) in tasks.enumerate() {
            if index > 0 {
                out.push(b',');
            }
            out.extend_from_slice(b"{\"id\":");
            write_slot(&mut out, record.get(ID));
            out.extend_from_slice(b",\"title\":");
            write_slot(&mut out, record.get(TITLE));
            out.extend_from_slice(b",\"snippet\":");
            write_string(&mut out, &found);
            out.push(b'}');
        }
        out.extend_from_slice(b"]}");
        String::from_utf8(out).unwrap_or_default()
    }

    pub fn project_ids(&self) -> impl Iterator<Item = &str> {
        self.events
            .iter()
            .filter_map(|record| record.get(event::PROJECT).text())
            .chain(
                self.tasks
                    .iter()
                    .filter_map(|record| record.get(task::PROJECT).text()),
            )
    }
}

pub fn decode_records(source: &str) -> Result<Parsed<'_>, Invalid> {
    if source.is_empty() {
        return Ok(Parsed {
            revision: Cow::Borrowed(""),
            events: Vec::new(),
            tasks: Vec::new(),
        });
    }
    let document = parse_document(source)
        .map_err(|_| Invalid("invalid_json"))?
        .filter(|document| document.object)
        .ok_or(Invalid("invalid_document"))?;
    let version = document.version.number();
    if version.is_some_and(|version| version > 2.0) {
        return Err(Invalid("unsupported_version"));
    }
    let current = version == Some(2.0);
    let events = document
        .events
        .unwrap_or_default()
        .into_iter()
        .map(|record| {
            let mut record = record.ok_or(Invalid("invalid_event"))?;
            for index in [SOURCE_AT, SYNC_AT] {
                if !(current && record.get(index).truthy()) {
                    record.set(index, Slot::Str(Cow::Borrowed("local")));
                }
            }
            decoded(Some(record), EVENT, "invalid_event")
        })
        .collect::<Result<Vec<_>, _>>()?;
    let tasks = document
        .tasks
        .unwrap_or_default()
        .into_iter()
        .map(|record| decoded(record, TASK, "invalid_task"))
        .collect::<Result<Vec<_>, _>>()?;
    validate_events(&events)?;
    validate_tasks(&tasks)?;
    let revision = match document.revision {
        Slot::Str(revision) => revision,
        _ => Cow::Borrowed(""),
    };
    Ok(Parsed {
        revision,
        events,
        tasks,
    })
}

pub fn decode(source: &str) -> Result<String, Invalid> {
    decode_records(source).map(|parsed| parsed.render(false))
}

fn trim_record(record: &mut Record, trimmed: [usize; 2]) {
    let title = record.get(TITLE).trimmed();
    record.set(TITLE, title);
    for index in trimmed {
        let value = record.get(index).trimmed();
        record.set(
            index,
            if value.text().is_some() {
                value
            } else {
                Slot::Missing
            },
        );
    }
}

const EVENT_TRIMMED: [usize; 2] = [event::DETAILS, event::PROJECT];
const TASK_TRIMMED: [usize; 2] = [task::NOTES, task::PROJECT];

pub struct Payload<'a> {
    pub expected_revision: Option<Cow<'a, str>>,
    pub events: Vec<Record<'a>>,
    pub tasks: Vec<Record<'a>>,
}

struct PayloadVisitor;

impl<'de> Visitor<'de> for PayloadVisitor {
    type Value = Option<Payload<'de>>;

    fn expecting(&self, formatter: &mut fmt::Formatter) -> fmt::Result {
        formatter.write_str("a JSON value")
    }

    fn visit_bool<E>(self, _: bool) -> Result<Self::Value, E> {
        Ok(None)
    }

    fn visit_i64<E>(self, _: i64) -> Result<Self::Value, E> {
        Ok(None)
    }

    fn visit_u64<E>(self, _: u64) -> Result<Self::Value, E> {
        Ok(None)
    }

    fn visit_f64<E>(self, _: f64) -> Result<Self::Value, E> {
        Ok(None)
    }

    fn visit_str<E>(self, _: &str) -> Result<Self::Value, E> {
        Ok(None)
    }

    fn visit_unit<E>(self) -> Result<Self::Value, E> {
        Ok(None)
    }

    fn visit_seq<A: SeqAccess<'de>>(self, mut seq: A) -> Result<Self::Value, A::Error> {
        while seq.next_element::<IgnoredAny>()?.is_some() {}
        Ok(None)
    }

    fn visit_map<A: MapAccess<'de>>(self, mut map: A) -> Result<Self::Value, A::Error> {
        let mut expected = Slot::Missing;
        let mut events: List<'de> = None;
        let mut tasks: List<'de> = None;
        while let Some(key) = map.next_key::<Cow<'de, str>>()? {
            match key.as_ref() {
                "expectedRevision" => expected = map.next_value()?,
                "events" => {
                    events = map.next_value_seed(ListShape(Shape {
                        fields: EVENT,
                        keep: false,
                    }))?
                }
                "tasks" => {
                    tasks = map.next_value_seed(ListShape(Shape {
                        fields: TASK,
                        keep: false,
                    }))?
                }
                _ => {
                    map.next_value::<IgnoredAny>()?;
                }
            }
        }
        let expected_revision = match expected {
            Slot::Missing => None,
            Slot::Str(text) => Some(text),
            _ => return Ok(None),
        };
        let conforming = |list: List<'de>, fields: &[Field]| -> Option<Vec<Record<'de>>> {
            list?
                .into_iter()
                .map(|record| record.filter(|record| record.conforms(fields)))
                .collect()
        };
        let (Some(events), Some(tasks)) = (conforming(events, EVENT), conforming(tasks, TASK))
        else {
            return Ok(None);
        };
        Ok(Some(Payload {
            expected_revision,
            events,
            tasks,
        }))
    }
}

pub fn parse_payload(source: &str) -> Option<Payload<'_>> {
    let mut deserializer = serde_json::Deserializer::from_str(source);
    let payload = deserializer.deserialize_any(PayloadVisitor).ok()?;
    deserializer.end().ok()?;
    payload
}

pub fn encode_records<'a>(
    mut events: Vec<Record<'a>>,
    mut tasks: Vec<Record<'a>>,
    revision: &'a str,
) -> Result<Parsed<'a>, Invalid> {
    events
        .iter_mut()
        .for_each(|record| trim_record(record, EVENT_TRIMMED));
    validate_events(&events)?;
    tasks
        .iter_mut()
        .for_each(|record| trim_record(record, TASK_TRIMMED));
    validate_tasks(&tasks)?;
    for record in &events {
        if !is_real_date(record.get(event::DATE).raw().unwrap_or("")) {
            return Err(Invalid("invalid_date"));
        }
        if record
            .get(event::END_DATE)
            .text()
            .is_some_and(|date| !is_real_date(date))
        {
            return Err(Invalid("invalid_end_date"));
        }
    }
    for record in &tasks {
        if record
            .get(task::DUE)
            .text()
            .is_some_and(|date| !is_real_date(date))
            || record
                .get(task::SCHEDULED)
                .text()
                .is_some_and(|date| !is_real_date(date))
        {
            return Err(Invalid("invalid_task_due"));
        }
    }
    Ok(Parsed {
        revision: Cow::Borrowed(revision),
        events,
        tasks,
    })
}

pub fn parse_lists<'a>(
    events: &'a str,
    tasks: &'a str,
) -> Result<(Vec<Record<'a>>, Vec<Record<'a>>), Invalid> {
    Ok((list(events, EVENT)?, list(tasks, TASK)?))
}

fn list<'a>(source: &'a str, fields: &'static [Field]) -> Result<Vec<Record<'a>>, Invalid> {
    parse_list(source, Shape { fields, keep: true })
        .ok()
        .flatten()
        .ok_or(Invalid("invalid_document"))?
        .into_iter()
        .map(|record| {
            record
                .filter(|record| record.conforms(fields))
                .ok_or(Invalid("invalid_document"))
        })
        .collect()
}

pub fn encode(events: &str, tasks: &str, revision: &str) -> Result<String, Invalid> {
    let (events, tasks) = parse_lists(events, tasks)?;
    encode_records(events, tasks, revision).map(|parsed| parsed.render(true))
}

fn unique(records: &[Record]) -> bool {
    let mut seen = HashSet::with_capacity(records.len());
    records
        .iter()
        .all(|record| seen.insert(record.get(ID).raw()))
}

fn validate_events(events: &[Record]) -> Result<(), Invalid> {
    if events.len() > LIMIT {
        return Err(Invalid("too_many_events"));
    }
    if !unique(events) {
        return Err(Invalid("duplicate_id"));
    }
    for record in events {
        let text = |index: usize| record.get(index).text();
        let date = record.get(event::DATE).raw().unwrap_or("");
        let start = text(event::START);
        let end = text(event::END);
        let end_date = text(event::END_DATE);
        let source = record.get(SOURCE_AT).raw();
        let sync = record.get(SYNC_AT).raw();
        let outbox_key = text(event::OUTBOX_KEY);
        if text(ID).is_none()
            || text(TITLE).is_none_or(|title| code_points(title) > 300)
            || !is_date_shape(date)
        {
            return Err(Invalid("invalid_event"));
        }
        if start.is_some_and(|start| !is_clock(start)) || end.is_some_and(|end| !is_clock(end)) {
            return Err(Invalid("invalid_time"));
        }
        if start.is_some() != end.is_some() {
            return Err(Invalid("invalid_time_range"));
        }
        if let (Some(start), Some(end)) = (start, end) {
            if end_date.is_none_or(|end_date| end_date == date) && end <= start {
                return Err(Invalid("invalid_range"));
            }
        }
        if let Some(end_date) = end_date {
            if !is_date_shape(end_date) {
                return Err(Invalid("invalid_end_date"));
            }
            if end_date < date {
                return Err(Invalid("invalid_date_range"));
            }
        }
        if text(event::DETAILS).is_some_and(|details| code_points(details) > 20_000) {
            return Err(Invalid("invalid_details"));
        }
        if text(event::PROJECT).is_some_and(|id| !project_id(id)) {
            return Err(Invalid("invalid_project"));
        }
        if source == Some("local") && sync != Some("local") {
            return Err(Invalid("invalid_sync_state"));
        }
        if source == Some("google")
            && (text(event::PROVIDER).is_none()
                || record.get(event::CALENDAR).raw() != Some("primary")
                || !record.get(event::ALL_DAY).present()
                || !whole_non_negative(record.get(event::PARTICIPANTS))
                || sync == Some("local"))
        {
            return Err(Invalid("invalid_provider_event"));
        }
        let account = record.get(event::ACCOUNT);
        if account.present() && (source != Some("google") || !account.raw().is_some_and(account_id))
        {
            return Err(Invalid("invalid_provider_account"));
        }
        if record.get(event::OUTBOX_KIND).truthy() != outbox_key.is_some()
            || outbox_key.is_some_and(|key| utf16_len(key) > 256)
            || (source == Some("local") && outbox_key.is_some())
            || (sync == Some("synced") && outbox_key.is_some())
        {
            return Err(Invalid("invalid_outbox_reference"));
        }
    }
    Ok(())
}

fn validate_tasks(tasks: &[Record]) -> Result<(), Invalid> {
    if tasks.len() > LIMIT {
        return Err(Invalid("too_many_tasks"));
    }
    if !unique(tasks) {
        return Err(Invalid("duplicate_task_id"));
    }
    for record in tasks {
        let text = |index: usize| record.get(index).text();
        let start = text(task::START);
        let end = text(task::END);
        let scheduled = text(task::SCHEDULED);
        let source = record.get(SOURCE_AT).raw();
        let sync = record.get(SYNC_AT).raw();
        let outbox_key = text(task::OUTBOX_KEY);
        if text(ID).is_none() || text(TITLE).is_none_or(|title| code_points(title) > 300) {
            return Err(Invalid("invalid_task"));
        }
        if text(task::NOTES).is_some_and(|notes| code_points(notes) > 20_000) {
            return Err(Invalid("invalid_task_notes"));
        }
        if text(task::PROJECT).is_some_and(|id| !project_id(id)) {
            return Err(Invalid("invalid_task_project"));
        }
        if text(task::DUE).is_some_and(|date| !is_date_shape(date)) {
            return Err(Invalid("invalid_task_due"));
        }
        if scheduled.is_some_and(|date| !is_date_shape(date)) {
            return Err(Invalid("invalid_task_schedule"));
        }
        if start.is_some() != end.is_some()
            || ((start.is_some() || end.is_some()) && scheduled.is_none())
        {
            return Err(Invalid("invalid_task_time"));
        }
        if start.is_some_and(|start| !is_clock(start)) {
            return Err(Invalid("invalid_task_time"));
        }
        if let Some(end) = end {
            if !is_clock(end) || start.is_some_and(|start| end <= start) {
                return Err(Invalid("invalid_task_time"));
            }
        }
        if text(task::COMPLETED).is_some_and(|value| !parses_as_date(value)) {
            return Err(Invalid("invalid_task_completion"));
        }
        if !parses_as_date(record.get(task::CREATED).raw().unwrap_or(""))
            || !parses_as_date(record.get(task::UPDATED).raw().unwrap_or(""))
        {
            return Err(Invalid("invalid_task_timestamp"));
        }
        if source == Some("local") && sync != Some("local") {
            return Err(Invalid("invalid_task_sync_state"));
        }
        if source == Some("google")
            && (text(task::PROVIDER).is_none()
                || text(task::LIST).is_none()
                || text(task::LIST_TITLE).is_none()
                || sync == Some("local"))
        {
            return Err(Invalid("invalid_provider_task"));
        }
        let account = record.get(task::ACCOUNT);
        if account.present() && (source != Some("google") || !account.raw().is_some_and(account_id))
        {
            return Err(Invalid("invalid_provider_account"));
        }
        if record.get(task::OUTBOX_KIND).truthy() != outbox_key.is_some()
            || outbox_key.is_some_and(|key| utf16_len(key) > 256)
            || (source == Some("local")
                && (text(task::PROVIDER).is_some()
                    || text(task::LIST).is_some()
                    || text(task::ETAG).is_some()
                    || outbox_key.is_some()))
            || (sync == Some("synced") && outbox_key.is_some())
        {
            return Err(Invalid("invalid_task_outbox_reference"));
        }
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    const EVENT_JSON: &str = r#"{"id":"e1","title":" Review ","date":"2026-08-26","details":"  ","source":"local","syncState":"local"}"#;

    #[test]
    fn decodes_empty_and_array_documents() {
        let empty = r#"{"version":2,"revision":"","events":[],"tasks":[]}"#;
        assert_eq!(decode("").unwrap(), empty);
        assert_eq!(decode("[]").unwrap(), empty);
        assert_eq!(decode("nope"), Err(Invalid("invalid_json")));
        assert_eq!(decode("0"), Err(Invalid("invalid_document")));
        assert_eq!(
            decode(r#"{"version":3}"#),
            Err(Invalid("unsupported_version"))
        );
    }

    #[test]
    fn migrates_legacy_events_and_strips_unknown_fields() {
        let source = r#"{"version":1,"events":[{"x":1,"syncState":"synced","source":"google","date":"2024-01-01","title":"a","id":"1"}]}"#;
        assert_eq!(
            decode(source).unwrap(),
            r#"{"version":2,"revision":"","events":[{"id":"1","title":"a","date":"2024-01-01","source":"local","syncState":"local"}],"tasks":[]}"#
        );
        assert_eq!(
            decode(r#"{"version":2,"events":[[]]}"#),
            Err(Invalid("invalid_event"))
        );
        assert_eq!(
            decode(r#"{"version":2,"tasks":[{"id":"t"}]}"#),
            Err(Invalid("invalid_task"))
        );
    }

    #[test]
    fn encodes_in_input_order_with_trimmed_fields() {
        let source = encode(&format!("[{EVENT_JSON}]"), "[]", "R1").unwrap();
        assert_eq!(
            source,
            "{\n  \"version\": 2,\n  \"revision\": \"R1\",\n  \"events\": [\n    {\n      \"id\": \"e1\",\n      \"title\": \"Review\",\n      \"date\": \"2026-08-26\",\n      \"source\": \"local\",\n      \"syncState\": \"local\"\n    }\n  ],\n  \"tasks\": []\n}\n"
        );
    }

    #[test]
    fn rejects_impossible_dates_only_when_saving() {
        let event = EVENT_JSON.replace("2026-08-26", "2024-02-31");
        assert_eq!(
            encode(&format!("[{event}]"), "[]", "R"),
            Err(Invalid("invalid_date"))
        );
        assert!(decode(&format!(r#"{{"version":2,"events":[{event}]}}"#)).is_ok());
    }

    #[test]
    fn checks_provider_events() {
        let event = r#"{"id":"g","title":"G","date":"2026-08-26","providerId":"p","calendarId":"primary","allDay":false,"participantCount":2,"source":"google","syncState":"synced"}"#;
        assert!(encode(&format!("[{event}]"), "[]", "R").is_ok());
        let fractional = event.replace("\"participantCount\":2", "\"participantCount\":2.5");
        assert_eq!(
            encode(&format!("[{fractional}]"), "[]", "R"),
            Err(Invalid("invalid_provider_event"))
        );
        let account = event.replace("\"providerId\"", "\"accountId\":\"\",\"providerId\"");
        assert_eq!(
            encode(&format!("[{account}]"), "[]", "R"),
            Err(Invalid("invalid_provider_account"))
        );
    }

    #[test]
    fn rejects_bad_task_times() {
        let task = r#"{"id":"t","title":"T","scheduledDate":"2026-08-26","start":"10:00","end":"09:00","createdAt":"2026-08-26T10:00:00.000Z","updatedAt":"2026-08-26T10:00:00.000Z","source":"local","syncState":"local"}"#;
        assert_eq!(
            encode("[]", &format!("[{task}]"), "R"),
            Err(Invalid("invalid_task_time"))
        );
    }

    #[test]
    fn searches_titles_details_and_notes() {
        let source = r#"{"version":2,"events":[{"id":"e1","title":"Lunch","date":"2026-11-30","details":"talk about the Deploy","source":"local","syncState":"local"}],"tasks":[{"id":"t1","title":"Deploy notes","createdAt":"2026-11-01T00:00:00.000Z","updatedAt":"2026-11-01T00:00:00.000Z","source":"local","syncState":"local"}]}"#;
        let parsed = decode_records(source).unwrap();
        assert_eq!(
            parsed.search("deploy", 8),
            r#"{"events":[{"id":"e1","title":"Lunch","date":"2026-11-30","snippet":"talk about the Deploy"}],"tasks":[{"id":"t1","title":"Deploy notes","snippet":"Deploy notes"}]}"#
        );
        assert_eq!(parsed.search("gym", 8), r#"{"events":[],"tasks":[]}"#);
    }
}
