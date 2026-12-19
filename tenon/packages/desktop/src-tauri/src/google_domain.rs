use serde_json::{json, Map, Value};
use sha2::{Digest, Sha256};

pub const OUTBOX_LIMIT: usize = 100;
pub const OUTBOX_MAX_ATTEMPTS: u64 = 5;
pub const EVENT_LIMIT: usize = 5_000;
const TITLE_LIMIT: usize = 300;
const DETAILS_LIMIT: usize = 20_000;

pub fn scopes(access: &str) -> Vec<&'static str> {
    if access == "write" {
        vec![
            "https://www.googleapis.com/auth/calendar.readonly",
            "https://www.googleapis.com/auth/calendar.events",
            "https://www.googleapis.com/auth/tasks",
        ]
    } else {
        vec!["https://www.googleapis.com/auth/calendar.readonly", "https://www.googleapis.com/auth/tasks.readonly"]
    }
}

pub fn event_id(idempotency_key: &str) -> String {
    hex::encode(Sha256::digest(idempotency_key.as_bytes()))[..32].to_string()
}

fn s<'a>(value: &'a Value, key: &str) -> Option<&'a str> {
    value.get(key).and_then(Value::as_str)
}

fn shift_date(value: &str, days: i64) -> Result<String, String> {
    let date = chrono::NaiveDate::parse_from_str(value, "%Y-%m-%d").map_err(|_| "google_date_invalid".to_string())?;
    Ok((date + chrono::Duration::days(days)).format("%Y-%m-%d").to_string())
}

fn char_slice(value: &str, start: usize, end: usize) -> String {
    value.chars().skip(start).take(end - start).collect()
}

pub fn normalize_event(input: &Value, account_id: &str, time_zone: Option<&str>) -> Option<Value> {
    let id = s(input, "id")?;
    if s(input, "status") == Some("cancelled") {
        return None;
    }
    let start = input.get("start")?;
    let end = input.get("end")?;
    let all_day = start.get("date").is_some_and(Value::is_string);
    let start_time = s(start, "dateTime");
    let end_time = s(end, "dateTime");
    let date = if all_day { s(start, "date").map(str::to_string) } else { start_time.map(|value| char_slice(value, 0, 10)) }?;
    if date.is_empty() {
        return None;
    }
    let end_date = match (all_day, s(end, "date")) {
        (true, Some(value)) => shift_date(value, -1).ok(),
        _ => end_time.map(|value| char_slice(value, 0, 10)),
    };
    let mut out = Map::new();
    out.insert("accountId".into(), json!(account_id));
    out.insert("providerId".into(), json!(id));
    out.insert("calendarId".into(), json!("primary"));
    let title = s(input, "summary").map(str::trim).filter(|value| !value.is_empty()).unwrap_or("Untitled event");
    out.insert("title".into(), json!(title));
    out.insert("date".into(), json!(date));
    if let Some(end_date) = end_date.filter(|value| *value != date) {
        out.insert("endDate".into(), json!(end_date));
    }
    if let Some(value) = start_time {
        out.insert("start".into(), json!(char_slice(value, 11, 16)));
    }
    if let Some(value) = end_time {
        out.insert("end".into(), json!(char_slice(value, 11, 16)));
    }
    if let Some(details) = s(input, "description").filter(|value| !value.is_empty()) {
        out.insert("details".into(), json!(details));
    }
    let zone = if all_day {
        s(start, "timeZone").or_else(|| s(end, "timeZone")).map(str::to_string)
    } else {
        time_zone.map(str::to_string).or_else(|| s(start, "timeZone").or_else(|| s(end, "timeZone")).map(str::to_string))
    };
    if let Some(zone) = zone.filter(|value| !value.is_empty()) {
        out.insert("timezone".into(), json!(zone));
    }
    out.insert("allDay".into(), json!(all_day));
    if let Some(series) = s(input, "recurringEventId").filter(|value| !value.is_empty()) {
        out.insert("recurringSeriesId".into(), json!(series));
    }
    let attendees = input.get("attendees").and_then(Value::as_array).map(Vec::len).unwrap_or(0);
    out.insert("participantCount".into(), json!(attendees));
    if let Some(etag) = s(input, "etag").filter(|value| !value.is_empty()) {
        out.insert("etag".into(), json!(etag));
    }
    Some(Value::Object(out))
}

pub fn event_payload(event: &Value) -> Result<Value, String> {
    let participants = event.get("participantCount").and_then(Value::as_f64).unwrap_or(0.0);
    if s(event, "recurringSeriesId").is_some_and(|value| !value.is_empty()) || participants > 0.0 {
        return Err("google_write_requires_approval".into());
    }
    let title = s(event, "title").unwrap_or_default();
    let details = event.get("details").cloned().filter(|value| !value.is_null());
    let date = s(event, "date").unwrap_or_default();
    let end_date = s(event, "endDate").unwrap_or(date);
    let mut out = Map::new();
    out.insert("summary".into(), json!(title));
    if let Some(details) = details {
        out.insert("description".into(), details);
    }
    if event.get("allDay") == Some(&Value::Bool(true)) {
        out.insert("start".into(), json!({ "date": date }));
        out.insert("end".into(), json!({ "date": shift_date(end_date, 1)? }));
        return Ok(Value::Object(out));
    }
    let (Some(start), Some(end), Some(zone)) = (
        s(event, "start").filter(|v| !v.is_empty()),
        s(event, "end").filter(|v| !v.is_empty()),
        s(event, "timezone").filter(|v| !v.is_empty()),
    ) else {
        return Err("google_time_required".into());
    };
    out.insert("start".into(), json!({ "dateTime": format!("{date}T{start}:00"), "timeZone": zone }));
    out.insert("end".into(), json!({ "dateTime": format!("{end_date}T{end}:00"), "timeZone": zone }));
    Ok(Value::Object(out))
}

pub fn normalize_task(input: &Value, list_id: &str, list_title: &str, account_id: &str) -> Option<Value> {
    let id = s(input, "id")?;
    if input.get("deleted") == Some(&Value::Bool(true)) {
        return None;
    }
    let updated = s(input, "updated").filter(|value| !value.is_empty())?;
    let mut out = Map::new();
    out.insert("accountId".into(), json!(account_id));
    out.insert("providerId".into(), json!(id));
    out.insert("taskListId".into(), json!(list_id));
    let list = list_title.trim();
    out.insert("taskListTitle".into(), json!(if list.is_empty() { "Google Tasks" } else { list }));
    let title = s(input, "title").map(str::trim).filter(|value| !value.is_empty()).unwrap_or("Untitled task");
    out.insert("title".into(), json!(title));
    if let Some(notes) = s(input, "notes").filter(|value| !value.is_empty()) {
        out.insert("notes".into(), json!(notes));
    }
    if let Some(due) = s(input, "due").filter(|value| !value.is_empty()) {
        out.insert("dueDate".into(), json!(char_slice(due, 0, 10)));
    }
    if s(input, "status") == Some("completed") {
        if let Some(completed) = s(input, "completed").filter(|value| !value.is_empty()) {
            out.insert("completedAt".into(), json!(completed));
        }
    }
    out.insert("updatedAt".into(), json!(updated));
    if let Some(etag) = s(input, "etag").filter(|value| !value.is_empty()) {
        out.insert("etag".into(), json!(etag));
    }
    Some(Value::Object(out))
}

pub fn task_payload(task: &Value) -> Result<Value, String> {
    let title = s(task, "title").unwrap_or_default();
    let notes = s(task, "notes");
    if title.trim().is_empty() || title.encode_utf16().count() > 300 || notes.map(|n| n.encode_utf16().count()).unwrap_or(0) > 8_192 {
        return Err("google_task_invalid".into());
    }
    let notes = notes.map(str::trim).filter(|value| !value.is_empty());
    let due = s(task, "dueDate").filter(|value| !value.is_empty()).map(|due| format!("{due}T00:00:00.000Z"));
    let completed = s(task, "completedAt").filter(|value| !value.is_empty());
    Ok(json!({
        "title": title.trim(),
        "notes": notes,
        "due": due,
        "status": if completed.is_some() { "completed" } else { "needsAction" },
        "completed": completed,
    }))
}

pub fn granted_access(scope: Option<&str>) -> Option<&'static str> {
    let granted: Vec<&str> = scope.unwrap_or_default().split_whitespace().collect();
    let has = |item: &str| granted.contains(&format!("https://www.googleapis.com/auth/{item}").as_str());
    if !has("calendar.readonly") {
        return None;
    }
    if has("calendar.events") && has("tasks") {
        return Some("write");
    }
    (has("tasks") || has("tasks.readonly")).then_some("read")
}

pub fn classify_error(status: u16, url: &str, body: &str) -> (String, &'static str, Option<String>) {
    let api = if url::Url::parse(url).ok().and_then(|url| url.host_str().map(str::to_string)).as_deref() == Some("tasks.googleapis.com") {
        "tasks"
    } else {
        "calendar"
    };
    let parsed: Value = serde_json::from_str(body).unwrap_or(Value::Null);
    let error = parsed.get("error").cloned().unwrap_or(Value::Null);
    let mut reasons: Vec<String> = Vec::new();
    for key in ["details", "errors"] {
        for item in error.get(key).and_then(Value::as_array).into_iter().flatten() {
            if let Some(reason) = s(item, "reason") {
                reasons.push(reason.to_string());
            }
        }
    }
    if let Some(status) = s(&error, "status") {
        reasons.push(status.to_string());
    }
    let reasons: Vec<String> = reasons
        .into_iter()
        .filter(|item| !item.is_empty() && item.len() <= 64 && item.chars().all(|c| c.is_ascii_alphabetic() || c == '_'))
        .collect();
    let has = |names: &[&str]| reasons.iter().any(|item| names.contains(&item.as_str()));
    let code = if has(&["SERVICE_DISABLED", "accessNotConfigured"]) {
        format!("google_api_disabled_{api}")
    } else if has(&["ACCESS_TOKEN_SCOPE_INSUFFICIENT", "insufficientPermissions"]) {
        "google_scope_missing".into()
    } else if status == 429 || has(&["RATE_LIMIT_EXCEEDED", "rateLimitExceeded", "userRateLimitExceeded"]) {
        "google_rate_limited".into()
    } else {
        format!("google_http_{status}")
    };
    (code, api, reasons.into_iter().next())
}

fn transient(status: u16) -> bool {
    status == 408 || status == 425 || status == 429 || status >= 500
}

pub fn outbox_failure_state(message: &str, attempts: u64) -> &'static str {
    if message == "google_conflict" {
        return "conflict";
    }
    if message.starts_with("google_api_disabled_") || message == "google_scope_missing" {
        return "failed";
    }
    let status = message
        .strip_prefix("google_http_")
        .filter(|rest| rest.len() == 3)
        .and_then(|rest| rest.parse::<u16>().ok())
        .filter(|status| *status != 0);
    if status.is_some_and(|status| !transient(status)) {
        return "failed";
    }
    if message == "google_reconnect_required" {
        return "offline";
    }
    if attempts >= OUTBOX_MAX_ATTEMPTS {
        "failed"
    } else {
        "offline"
    }
}

pub fn prune_outbox(entries: Vec<Value>) -> Vec<Value> {
    let excess = entries.len().saturating_sub(OUTBOX_LIMIT);
    if excess == 0 {
        return entries;
    }
    let state = |entry: &Value| s(entry, "state").unwrap_or_default().to_string();
    let mut drop: Vec<usize> = entries.iter().enumerate().filter(|(_, e)| state(e) == "succeeded").map(|(i, _)| i).collect();
    drop.extend(entries.iter().enumerate().filter(|(_, e)| matches!(state(e).as_str(), "failed" | "conflict")).map(|(i, _)| i));
    drop.truncate(excess);
    entries.into_iter().enumerate().filter(|(i, _)| !drop.contains(i)).map(|(_, e)| e).collect()
}

pub fn without_etag(item: &Value) -> Value {
    let mut item = item.clone();
    if let Some(map) = item.as_object_mut() {
        map.shift_remove("etag");
    }
    item
}

pub fn merge_queued_write(queued_kind: &str, queued_item: &Value, reached: bool, next_kind: &str, next_item: &Value, overwrite: bool) -> Option<(String, Value)> {
    let mut item = without_etag(next_item);
    if let Some(map) = item.as_object_mut() {
        map.insert("providerId".into(), queued_item.get("providerId").cloned().unwrap_or(Value::Null));
        if let Some(etag) = s(queued_item, "etag").filter(|etag| !etag.is_empty() && !overwrite) {
            map.insert("etag".into(), json!(etag));
        }
    }
    if next_kind != "delete" {
        let restored = if reached { "create" } else { "update" };
        let kind = if queued_kind == "delete" { restored } else { queued_kind };
        return Some((kind.to_string(), item));
    }
    if queued_kind == "create" && !reached {
        return None;
    }
    Some(("delete".into(), item))
}

pub fn finished_write_target(result: Option<&Value>, next: &Value) -> Option<Value> {
    let result = result.filter(|value| value.is_object())?;
    if result.get("accountId") != next.get("accountId") || result.get("taskListId") != next.get("taskListId") {
        return None;
    }
    let next_id = s(next, "providerId").unwrap_or_default();
    (Some(next_id) == s(result, "providerId") || next_id.starts_with("pending:")).then(|| result.clone())
}

pub fn settled_writes(operations: &[Value]) -> Vec<Value> {
    operations
        .iter()
        .filter(|operation| s(operation, "state") == Some("succeeded"))
        .map(|operation| {
            let mut out = Map::new();
            out.insert("idempotencyKey".into(), operation.pointer("/input/idempotencyKey").cloned().unwrap_or(Value::Null));
            if let Some(id) = operation.get("result").and_then(|result| result.get("providerId")) {
                out.insert("providerId".into(), id.clone());
            }
            Value::Object(out)
        })
        .collect()
}

fn truncate(value: &str, limit: usize) -> String {
    if value.chars().count() > limit {
        value.chars().take(limit).collect::<String>().trim().to_string()
    } else {
        value.to_string()
    }
}

fn clock(total: i64) -> String {
    format!("{:02}:{:02}", total / 60, total % 60)
}

fn minute_after(start: &str) -> Option<(String, String)> {
    let (hours, minutes) = start.split_once(':')?;
    let (hours, minutes): (i64, i64) = (hours.parse().ok()?, minutes.parse().ok()?);
    let begin_minutes = hours * 60 + minutes;
    let total = (begin_minutes + 1).min(23 * 60 + 59);
    let begin = if total == begin_minutes { total - 1 } else { begin_minutes };
    Some((clock(begin), clock(total)))
}

pub fn sanitize_event(event: Value) -> Value {
    let mut event = event;
    let Some(map) = event.as_object_mut() else { return event };
    let title = truncate(map.get("title").and_then(Value::as_str).unwrap_or_default().trim(), TITLE_LIMIT);
    map.insert("title".into(), json!(if title.is_empty() { "Untitled event".to_string() } else { title }));
    let details = map.shift_remove("details").and_then(|value| value.as_str().map(str::to_string));
    if let Some(details) = details.map(|value| value.trim().to_string()).filter(|value| !value.is_empty()) {
        map.insert("details".into(), json!(truncate(&details, DETAILS_LIMIT)));
    }
    let same_day = map.get("endDate").and_then(Value::as_str).is_none_or(|end| Some(end) == map.get("date").and_then(Value::as_str));
    let start = map.get("start").and_then(Value::as_str).map(str::to_string);
    let end = map.get("end").and_then(Value::as_str).map(str::to_string);
    if let (Some(start), Some(end)) = (start, end) {
        if same_day && end <= start {
            if let Some((begin, finish)) = minute_after(&start) {
                map.insert("start".into(), json!(begin));
                map.insert("end".into(), json!(finish));
            }
        }
    }
    event
}

pub fn sanitize_task(task: Value) -> Value {
    let mut task = task;
    let Some(map) = task.as_object_mut() else { return task };
    let notes = map.shift_remove("notes").and_then(|value| value.as_str().map(str::to_string));
    let title = truncate(map.get("title").and_then(Value::as_str).unwrap_or_default().trim(), TITLE_LIMIT);
    map.insert("title".into(), json!(if title.is_empty() { "Untitled task".to_string() } else { title }));
    let list = truncate(map.get("taskListTitle").and_then(Value::as_str).unwrap_or_default().trim(), TITLE_LIMIT);
    map.insert("taskListTitle".into(), json!(if list.is_empty() { "Google Tasks".to_string() } else { list }));
    if let Some(notes) = notes.map(|value| value.trim().to_string()).filter(|value| !value.is_empty()) {
        map.insert("notes".into(), json!(truncate(&notes, DETAILS_LIMIT)));
    }
    task
}

pub fn nearest_events(events: Vec<Value>, today: &str) -> Vec<Value> {
    if events.len() <= EVENT_LIMIT {
        return events;
    }
    let origin = chrono::NaiveDate::parse_from_str(today, "%Y-%m-%d").ok();
    let distance = |event: &Value| {
        let date = s(event, "date").and_then(|date| chrono::NaiveDate::parse_from_str(date, "%Y-%m-%d").ok());
        match (date, origin) {
            (Some(date), Some(origin)) => (date - origin).num_days().abs(),
            _ => i64::MAX,
        }
    };
    let mut order: Vec<usize> = (0..events.len()).collect();
    order.sort_by_key(|index| distance(&events[*index]));
    let kept: std::collections::HashSet<usize> = order.into_iter().take(EVENT_LIMIT).collect();
    events.into_iter().enumerate().filter(|(index, _)| kept.contains(index)).map(|(_, event)| event).collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn normalizes_all_day_and_timed_events() {
        let all_day = json!({ "id": "a", "summary": " Trip ", "start": { "date": "2026-01-01" }, "end": { "date": "2026-01-03" } });
        let event = normalize_event(&all_day, "acc", Some("Europe/Paris")).unwrap();
        assert_eq!(event["endDate"], "2026-01-02");
        assert_eq!(event["title"], "Trip");
        assert!(event.get("timezone").is_none());
        let timed = json!({ "id": "b", "start": { "dateTime": "2026-01-01T09:30:00+01:00" }, "end": { "dateTime": "2026-01-01T10:00:00+01:00" } });
        let event = normalize_event(&timed, "acc", Some("Europe/Paris")).unwrap();
        assert_eq!(event["start"], "09:30");
        assert_eq!(event["title"], "Untitled event");
        assert_eq!(event["timezone"], "Europe/Paris");
        assert!(normalize_event(&json!({ "id": "c", "status": "cancelled", "start": {}, "end": {} }), "acc", None).is_none());
    }

    #[test]
    fn builds_event_payloads() {
        let event = json!({ "title": "x", "date": "2026-02-28", "allDay": true, "participantCount": 0 });
        assert_eq!(event_payload(&event).unwrap()["end"]["date"], "2026-03-01");
        let timed = json!({ "title": "x", "date": "2026-02-28", "allDay": false, "participantCount": 0 });
        assert_eq!(event_payload(&timed).unwrap_err(), "google_time_required");
        let shared = json!({ "title": "x", "date": "2026-02-28", "participantCount": 2 });
        assert_eq!(event_payload(&shared).unwrap_err(), "google_write_requires_approval");
    }

    #[test]
    fn classifies_errors_and_failure_states() {
        let body = r#"{"error":{"errors":[{"reason":"accessNotConfigured"}]}}"#;
        assert_eq!(classify_error(403, "https://tasks.googleapis.com/x", body).0, "google_api_disabled_tasks");
        assert_eq!(classify_error(429, "https://www.googleapis.com/x", "").0, "google_rate_limited");
        assert_eq!(outbox_failure_state("google_http_404", 1), "failed");
        assert_eq!(outbox_failure_state("google_http_503", 1), "offline");
        assert_eq!(outbox_failure_state("google_http_503", 5), "failed");
        assert_eq!(outbox_failure_state("google_conflict", 1), "conflict");
    }

    #[test]
    fn merges_queued_writes() {
        let queued = json!({ "providerId": "p", "etag": "e" });
        let next = json!({ "providerId": "q", "title": "t", "etag": "n" });
        let (kind, item) = merge_queued_write("create", &queued, false, "update", &next, false).unwrap();
        assert_eq!(kind, "create");
        assert_eq!(item["providerId"], "p");
        assert_eq!(item["etag"], "e");
        assert!(merge_queued_write("create", &queued, false, "delete", &next, false).is_none());
        assert_eq!(merge_queued_write("delete", &queued, true, "update", &next, true).unwrap().0, "create");
    }

    #[test]
    fn widens_zero_length_events_by_a_minute() {
        let event = sanitize_event(json!({ "title": "x", "date": "2026-01-01", "start": "10:00", "end": "09:00" }));
        assert_eq!(event["end"], "10:01");
        let late = sanitize_event(json!({ "title": "x", "date": "2026-01-01", "start": "23:59", "end": "23:59" }));
        assert_eq!(late["start"], "23:58");
    }

    #[test]
    fn reads_granted_access() {
        let base = "https://www.googleapis.com/auth/";
        let write = format!("{base}calendar.readonly {base}calendar.events {base}tasks");
        assert_eq!(granted_access(Some(&write)), Some("write"));
        assert_eq!(granted_access(Some(&format!("{base}calendar.readonly {base}tasks.readonly"))), Some("read"));
        assert_eq!(granted_access(Some("")), None);
    }
}
