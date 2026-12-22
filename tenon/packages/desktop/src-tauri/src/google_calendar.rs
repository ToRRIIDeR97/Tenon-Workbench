use crate::google_domain as domain;
use crate::logging::{self, Level};
use crate::oauth;
use crate::secrets;
use crate::store::settings;
use serde_json::{json, Map, Value};
use std::collections::HashMap;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Mutex;
use std::time::{Duration, Instant};
use tokio::sync::watch;

const STORE: &str = "second-brain.google";
const AUTHORIZE: &str = "https://accounts.google.com/o/oauth2/v2/auth";
const TOKEN: &str = "https://oauth2.googleapis.com/token";
const REVOKE: &str = "https://oauth2.googleapis.com/revoke";
const CALENDAR: &str = "https://www.googleapis.com/calendar/v3/calendars/primary";
const TASK_LISTS: &str = "https://tasks.googleapis.com/tasks/v1/users/@me/lists";
const TASKS: &str = "https://tasks.googleapis.com/tasks/v1/lists";
const TASK_LIMIT: usize = 5_000;
const LEGACY_KEYS: [&str; 6] = ["clientId", "clientSecret", "refreshToken", "access", "accountLabel", "lastSyncedAt"];
const SUCCESS_PAGE: &str = "<p>Google Calendar is connected. You can close this window.</p>";

fn events_endpoint() -> String {
    format!("{CALENDAR}/events")
}

pub fn builtin_client() -> Option<(String, String)> {
    let id = option_env!("MAIN_VITE_GOOGLE_CLIENT_ID").unwrap_or_default();
    let secret = option_env!("MAIN_VITE_GOOGLE_CLIENT_SECRET").unwrap_or_default();
    oauth::validate_client(id, secret).ok()
}

#[derive(Clone)]
struct Account {
    id: String,
    email: Option<String>,
    label: String,
    client_id: String,
    client_secret: String,
    refresh_token: String,
    access: String,
    last_synced_at: Option<String>,
}

#[derive(Default)]
struct State {
    consent: Option<watch::Sender<bool>>,
    errors: HashMap<String, String>,
    tokens: HashMap<String, (String, String, Instant)>,
}

static BUSY: AtomicBool = AtomicBool::new(false);

fn state() -> &'static Mutex<State> {
    static STATE: std::sync::OnceLock<Mutex<State>> = std::sync::OnceLock::new();
    STATE.get_or_init(Default::default)
}

struct Busy;

impl Busy {
    fn take() -> Result<Self, String> {
        if BUSY.swap(true, Ordering::SeqCst) {
            return Err("google_operation_busy".into());
        }
        Ok(Busy)
    }
}

impl Drop for Busy {
    fn drop(&mut self) {
        BUSY.store(false, Ordering::SeqCst);
    }
}

fn check_idle() -> Result<(), String> {
    if BUSY.load(Ordering::SeqCst) {
        Err("google_operation_busy".into())
    } else {
        Ok(())
    }
}

fn now_iso() -> String {
    chrono::Utc::now().format("%Y-%m-%dT%H:%M:%S%.3fZ").to_string()
}

fn range_date(days: i64) -> String {
    (chrono::Utc::now() + chrono::Duration::days(days)).format("%Y-%m-%dT%H:%M:%S%.3fZ").to_string()
}

fn get(key: &str) -> Value {
    settings().get_in(STORE, key).unwrap_or(Value::Null)
}

fn set(key: &str, value: Value) {
    settings().set_in(STORE, key, value);
}

fn text(value: &Value, key: &str) -> Option<String> {
    value.get(key).and_then(Value::as_str).filter(|text| !text.is_empty()).map(str::to_string)
}

fn raw_outbox(key: &str) -> Vec<Value> {
    get(key).as_array().cloned().unwrap_or_default().into_iter().filter(|item| item.get("id").is_some()).collect()
}

fn read_outbox(key: &str) -> Vec<Value> {
    raw_outbox(key).into_iter().filter(|item| item.get("accountId").is_some_and(Value::is_string)).collect()
}

fn persist_outbox(key: &str, value: Vec<Value>) {
    set(key, Value::Array(domain::prune_outbox(value)));
}

fn update_operation(key: &str, id: &str, patch: Value) {
    let list = read_outbox(key)
        .into_iter()
        .map(|mut operation| {
            if operation.get("id").and_then(Value::as_str) == Some(id) {
                if let (Some(target), Some(patch)) = (operation.as_object_mut(), patch.as_object()) {
                    for (name, value) in patch {
                        if value.is_null() && name == "lastError" {
                            target.shift_remove(name);
                        } else {
                            target.insert(name.clone(), value.clone());
                        }
                    }
                }
            }
            operation
        })
        .collect();
    persist_outbox(key, list);
}

fn migrate_legacy_store() {
    let id = uuid::Uuid::new_v4().to_string();
    let read = |key: &str| get(key).as_str().filter(|text| !text.is_empty()).map(str::to_string);
    if let (Some(client_id), Some(client_secret), Some(refresh_token)) = (read("clientId"), read("clientSecret"), read("refreshToken")) {
        let label = read("accountLabel");
        let mut account = Map::new();
        account.insert("id".into(), json!(id));
        if let Some(email) = label.as_ref().filter(|label| label.contains('@')) {
            account.insert("email".into(), json!(email));
        }
        account.insert("label".into(), json!(label.clone().unwrap_or_else(|| "Google".into())));
        account.insert("clientId".into(), json!(client_id));
        account.insert("clientSecret".into(), json!(client_secret));
        account.insert("refreshToken".into(), json!(refresh_token));
        account.insert("access".into(), json!(if get("access") == json!("write") { "write" } else { "read" }));
        if let Some(synced) = read("lastSyncedAt") {
            account.insert("lastSyncedAt".into(), json!(synced));
        }
        let tag = |list: Vec<Value>| -> Vec<Value> {
            list.into_iter()
                .map(|mut entry| {
                    if entry.get("accountId").and_then(Value::as_str).is_none_or(str::is_empty) {
                        entry["accountId"] = json!(id);
                    }
                    entry
                })
                .collect()
        };
        let mut accounts = get("accounts").as_array().cloned().unwrap_or_default();
        accounts.push(Value::Object(account));
        let outbox = tag(raw_outbox("outbox"));
        let task_outbox = tag(raw_outbox("taskOutbox"));
        set("accounts", Value::Array(accounts));
        set("outbox", Value::Array(outbox));
        set("taskOutbox", Value::Array(task_outbox));
    }
    for key in LEGACY_KEYS {
        settings().delete_in(STORE, key);
    }
}

fn stored_accounts() -> Vec<Value> {
    if LEGACY_KEYS.iter().any(|key| settings().has_in(STORE, key)) {
        migrate_legacy_store();
    }
    get("accounts")
        .as_array()
        .cloned()
        .unwrap_or_default()
        .into_iter()
        .filter(|item| item.get("id").is_some_and(Value::is_string) && item.get("clientId").is_some_and(Value::is_string))
        .collect()
}

fn read_accounts() -> Vec<Account> {
    stored_accounts()
        .into_iter()
        .filter_map(|item| {
            Some(Account {
                id: text(&item, "id")?,
                email: text(&item, "email"),
                label: item.get("label").and_then(Value::as_str).unwrap_or_default().to_string(),
                client_id: text(&item, "clientId")?,
                client_secret: secrets::decrypt(item.get("clientSecret").and_then(Value::as_str).unwrap_or_default()).ok()?,
                refresh_token: secrets::decrypt(item.get("refreshToken").and_then(Value::as_str).unwrap_or_default()).ok()?,
                access: if item.get("access") == Some(&json!("write")) { "write".into() } else { "read".into() },
                last_synced_at: text(&item, "lastSyncedAt"),
            })
        })
        .collect()
}

fn save_account(account: &Account) -> Result<(), String> {
    let mut stored = Map::new();
    stored.insert("clientId".into(), json!(account.client_id));
    stored.insert("clientSecret".into(), json!(secrets::encrypt(&account.client_secret)?));
    stored.insert("id".into(), json!(account.id));
    if let Some(email) = &account.email {
        stored.insert("email".into(), json!(email));
    }
    stored.insert("label".into(), json!(account.label));
    stored.insert("refreshToken".into(), json!(secrets::encrypt(&account.refresh_token)?));
    stored.insert("access".into(), json!(account.access));
    if let Some(synced) = &account.last_synced_at {
        stored.insert("lastSyncedAt".into(), json!(synced));
    }
    let stored = Value::Object(stored);
    let mut accounts = stored_accounts();
    match accounts.iter_mut().find(|item| item.get("id").and_then(Value::as_str) == Some(&account.id)) {
        Some(existing) => *existing = stored,
        None => accounts.push(stored),
    }
    set("accounts", Value::Array(accounts));
    Ok(())
}

fn update_account(id: &str, patch: Value) {
    let accounts = stored_accounts()
        .into_iter()
        .map(|mut account| {
            if account.get("id").and_then(Value::as_str) == Some(id) {
                if let (Some(target), Some(patch)) = (account.as_object_mut(), patch.as_object()) {
                    for (name, value) in patch {
                        target.insert(name.clone(), value.clone());
                    }
                }
            }
            account
        })
        .collect();
    set("accounts", Value::Array(accounts));
}

fn clear_tokens(account_id: Option<&str>) {
    let mut current = state().lock().expect("google lock");
    match account_id {
        Some(id) => drop(current.tokens.remove(id)),
        None => current.tokens.clear(),
    }
}

async fn token(account: &Account) -> Result<String, String> {
    if let Some((client, token, expires)) = state().lock().expect("google lock").tokens.get(&account.id).cloned() {
        if client == account.client_id && expires > Instant::now() {
            return Ok(token);
        }
    }
    clear_tokens(Some(&account.id));
    let tokens = oauth::request_token(
        TOKEN,
        &[
            ("client_id", &account.client_id),
            ("client_secret", &account.client_secret),
            ("refresh_token", &account.refresh_token),
            ("grant_type", "refresh_token"),
        ],
    )
    .await?;
    let access = tokens.get("access_token").and_then(Value::as_str).ok_or("google_reconnect_required")?.to_string();
    if let Some(rotated) = tokens.get("refresh_token").and_then(Value::as_str) {
        update_account(&account.id, json!({ "refreshToken": secrets::encrypt(rotated)? }));
    }
    let lifetime = tokens.get("expires_in").and_then(Value::as_i64).unwrap_or(0) * 1_000 - 60_000;
    if lifetime > 0 {
        state().lock().expect("google lock").tokens.insert(
            account.id.clone(),
            (account.client_id.clone(), access.clone(), Instant::now() + Duration::from_millis(lifetime as u64)),
        );
    }
    Ok(access)
}

fn fresh(account: &Account) -> bool {
    state()
        .lock()
        .expect("google lock")
        .tokens
        .get(&account.id)
        .is_some_and(|(client, _, expires)| *client == account.client_id && *expires > Instant::now())
}

async fn with_token<T, F, Fut>(account: &Account, request: F) -> Result<T, String>
where
    F: Fn(String) -> Fut,
    Fut: std::future::Future<Output = Result<T, String>>,
{
    let reused = fresh(account);
    match request(token(account).await?).await {
        Err(error) if reused && error == "google_reconnect_required" => {
            clear_tokens(Some(&account.id));
            request(token(account).await?).await
        }
        other => other,
    }
}

async fn provider_error(response: reqwest::Response, url: &str) -> String {
    let status = response.status().as_u16();
    let body = response.text().await.unwrap_or_default();
    let body: String = body.chars().take(64_000).collect();
    let (code, api, reason) = domain::classify_error(status, url, &body);
    logging::write("google", "google request failed", json!({ "api": api, "status": status, "reason": reason, "code": code }), Level::Warn);
    code
}

async fn provider_json(method: reqwest::Method, url: &str, access: &str, body: Option<&Value>, etag: Option<&str>, account_id: Option<&str>) -> Result<Value, String> {
    let mut request = oauth::http().request(method, url).bearer_auth(access).timeout(Duration::from_secs(30));
    if let Some(etag) = etag {
        request = request.header("If-Match", etag);
    }
    if let Some(body) = body {
        request = request.header("Content-Type", "application/json").body(body.to_string());
    }
    let response = request.send().await.map_err(|error| error.to_string())?;
    match response.status().as_u16() {
        401 => {
            if let Some(id) = account_id {
                clear_tokens(Some(id));
            }
            Err("google_reconnect_required".into())
        }
        412 => Err("google_conflict".into()),
        status if !(200..300).contains(&status) => Err(provider_error(response, url).await),
        _ => response.json().await.map_err(|error| error.to_string()),
    }
}

async fn provider_delete(url: &str, access: &str, etag: Option<&str>) -> Result<(), String> {
    let mut request = oauth::http().delete(url).bearer_auth(access).timeout(Duration::from_secs(30));
    if let Some(etag) = etag {
        request = request.header("If-Match", etag);
    }
    let response = request.send().await.map_err(|error| error.to_string())?;
    match response.status().as_u16() {
        401 => Err("google_reconnect_required".into()),
        412 => Err("google_conflict".into()),
        404 => Ok(()),
        status if !(200..300).contains(&status) => Err(provider_error(response, url).await),
        _ => Ok(()),
    }
}

fn local_time_zone() -> Option<String> {
    iana_time_zone::get_timezone().ok()
}

fn with_query(base: &str, pairs: &[(&str, String)]) -> String {
    let mut url = url::Url::parse(base).expect("google endpoint");
    {
        let mut query = url.query_pairs_mut();
        for (key, value) in pairs {
            query.append_pair(key, value);
        }
    }
    url.to_string()
}

async fn fetch_events(access: &str, account_id: &str) -> Result<Vec<Value>, String> {
    let zone = local_time_zone();
    let mut events = Vec::new();
    let mut page_token: Option<String> = None;
    loop {
        let mut pairs = vec![
            ("singleEvents", "true".to_string()),
            ("showDeleted", "false".to_string()),
            ("maxResults", "2500".to_string()),
            ("timeMin", range_date(-365)),
            ("timeMax", range_date(730)),
        ];
        if let Some(zone) = &zone {
            pairs.push(("timeZone", zone.clone()));
        }
        if let Some(token) = &page_token {
            pairs.push(("pageToken", token.clone()));
        }
        let page = provider_json(reqwest::Method::GET, &with_query(&events_endpoint(), &pairs), access, None, None, Some(account_id)).await?;
        for item in page.get("items").and_then(Value::as_array).into_iter().flatten() {
            if let Some(event) = domain::normalize_event(item, account_id, zone.as_deref()) {
                events.push(domain::sanitize_event(event));
            }
        }
        page_token = text(&page, "nextPageToken");
        if page_token.is_none() {
            break;
        }
    }
    Ok(domain::nearest_events(events, &chrono::Utc::now().format("%Y-%m-%d").to_string()))
}

async fn fetch_task_list(access: &str, account_id: &str, list_id: &str, list_title: &str) -> Result<Vec<Value>, String> {
    let mut tasks = Vec::new();
    let since = range_date(-365);
    let mut page_token: Option<String> = None;
    let base = format!("{TASKS}/{}/tasks", percent_encoding::utf8_percent_encode(list_id, percent_encoding::NON_ALPHANUMERIC));
    loop {
        let mut pairs = vec![
            ("maxResults", "100".to_string()),
            ("showCompleted", "true".to_string()),
            ("showHidden", "true".to_string()),
            ("showDeleted", "false".to_string()),
        ];
        if let Some(token) = &page_token {
            pairs.push(("pageToken", token.clone()));
        }
        let page = provider_json(reqwest::Method::GET, &with_query(&base, &pairs), access, None, None, Some(account_id)).await?;
        for item in page.get("items").and_then(Value::as_array).into_iter().flatten() {
            if let Some(task) = domain::normalize_task(item, list_id, list_title, account_id) {
                let recent = task.get("completedAt").and_then(Value::as_str).is_none_or(|completed| completed >= since.as_str());
                if recent {
                    tasks.push(domain::sanitize_task(task));
                }
            }
            if tasks.len() >= TASK_LIMIT {
                return Ok(tasks);
            }
        }
        page_token = text(&page, "nextPageToken");
        if page_token.is_none() {
            return Ok(tasks);
        }
    }
}

async fn fetch_tasks(access: &str, account_id: &str) -> Result<Vec<Value>, String> {
    let mut lists: Vec<(String, String)> = Vec::new();
    let mut page_token: Option<String> = None;
    loop {
        let mut pairs = vec![("maxResults", "1000".to_string())];
        if let Some(token) = &page_token {
            pairs.push(("pageToken", token.clone()));
        }
        let page = provider_json(reqwest::Method::GET, &with_query(TASK_LISTS, &pairs), access, None, None, Some(account_id)).await?;
        for item in page.get("items").and_then(Value::as_array).into_iter().flatten() {
            if let Some(id) = text(item, "id") {
                let title = item.get("title").and_then(Value::as_str).map(str::trim).filter(|t| !t.is_empty()).unwrap_or("Google Tasks");
                lists.push((id, title.to_string()));
            }
            if lists.len() >= 2_000 {
                break;
            }
        }
        page_token = if lists.len() < 2_000 { text(&page, "nextPageToken") } else { None };
        if page_token.is_none() {
            break;
        }
    }
    let mut results: Vec<Vec<Value>> = Vec::with_capacity(lists.len());
    for chunk in lists.chunks(3) {
        let batch = futures_util::future::join_all(chunk.iter().map(|(id, title)| fetch_task_list(access, account_id, id, title))).await;
        for result in batch {
            results.push(result?);
        }
    }
    Ok(results.into_iter().flatten().take(TASK_LIMIT).collect())
}

fn pending_event(input: &Value) -> Value {
    let mut event = input.get("event").cloned().unwrap_or(Value::Null);
    if input.get("kind") == Some(&json!("create")) {
        let key = input.get("idempotencyKey").and_then(Value::as_str).unwrap_or_default();
        event["providerId"] = json!(domain::event_id(key));
    }
    event
}

async fn dispatch(account: &Account, operation: &Value) -> Value {
    let id = operation.get("id").and_then(Value::as_str).unwrap_or_default().to_string();
    let attempts = operation.get("attempts").and_then(Value::as_u64).unwrap_or(0) + 1;
    let reached = operation.get("reached") == Some(&Value::Bool(true));
    update_operation("outbox", &id, json!({ "state": "pending", "attempts": attempts, "lastError": null }));
    let input = operation.get("input").cloned().unwrap_or(Value::Null);
    let kind = input.get("kind").and_then(Value::as_str).unwrap_or_default().to_string();
    let event = input.get("event").cloned().unwrap_or(Value::Null);
    let key = input.get("idempotencyKey").and_then(Value::as_str).unwrap_or_default().to_string();
    let result = with_token(account, |access| {
        let (kind, event, key) = (kind.clone(), event.clone(), key.clone());
        async move {
            let etag = event.get("etag").and_then(Value::as_str).map(str::to_string);
            if kind == "delete" {
                let provider = event.get("providerId").and_then(Value::as_str).unwrap_or_default();
                let url = format!("{}/{}", events_endpoint(), percent_encoding::utf8_percent_encode(provider, percent_encoding::NON_ALPHANUMERIC));
                provider_delete(&url, &access, etag.as_deref()).await?;
                return Ok(Value::Null);
            }
            let provider_id = if kind == "create" { domain::event_id(&key) } else { event.get("providerId").and_then(Value::as_str).unwrap_or_default().to_string() };
            let mut payload = domain::event_payload(&event)?;
            if kind == "create" {
                payload["id"] = json!(provider_id);
            }
            let item_url = format!("{}/{}", events_endpoint(), percent_encoding::utf8_percent_encode(&provider_id, percent_encoding::NON_ALPHANUMERIC));
            let (method, url) = if kind == "create" { (reqwest::Method::POST, events_endpoint()) } else { (reqwest::Method::PATCH, item_url.clone()) };
            let if_match = if kind == "update" { etag.as_deref() } else { None };
            let saved = match provider_json(method, &url, &access, Some(&payload), if_match, Some(&account.id)).await {
                Err(error) if kind == "create" && error == "google_http_409" => {
                    if reached {
                        let patch = domain::event_payload(&event)?;
                        provider_json(reqwest::Method::PATCH, &item_url, &access, Some(&patch), None, Some(&account.id)).await?
                    } else {
                        provider_json(reqwest::Method::GET, &item_url, &access, None, None, Some(&account.id)).await?
                    }
                }
                other => other?,
            };
            Ok(domain::normalize_event(&saved, &account.id, None).unwrap_or(Value::Null))
        }
    })
    .await;
    match result {
        Ok(event) => {
            update_operation("outbox", &id, json!({ "state": "succeeded", "result": event, "lastError": null }));
            json!({ "state": "synced", "event": event })
        }
        Err(message) => {
            let state = domain::outbox_failure_state(&message, attempts);
            update_operation("outbox", &id, json!({ "state": state, "lastError": message }));
            json!({ "state": state, "event": pending_event(&input) })
        }
    }
}

async fn dispatch_task(account: &Account, operation: &Value) -> Value {
    let id = operation.get("id").and_then(Value::as_str).unwrap_or_default().to_string();
    let attempts = operation.get("attempts").and_then(Value::as_u64).unwrap_or(0) + 1;
    update_operation("taskOutbox", &id, json!({ "state": "pending", "attempts": attempts, "lastError": null }));
    let input = operation.get("input").cloned().unwrap_or(Value::Null);
    let kind = input.get("kind").and_then(Value::as_str).unwrap_or_default().to_string();
    let task = input.get("task").cloned().unwrap_or(Value::Null);
    let result = with_token(account, |access| {
        let (kind, task) = (kind.clone(), task.clone());
        async move {
            let list = task.get("taskListId").and_then(Value::as_str).unwrap_or_default();
            let collection = format!("{TASKS}/{}/tasks", percent_encoding::utf8_percent_encode(list, percent_encoding::NON_ALPHANUMERIC));
            let provider = task.get("providerId").and_then(Value::as_str).unwrap_or_default();
            let item_url = format!("{collection}/{}", percent_encoding::utf8_percent_encode(provider, percent_encoding::NON_ALPHANUMERIC));
            let etag = task.get("etag").and_then(Value::as_str);
            if kind == "delete" {
                provider_delete(&item_url, &access, etag).await?;
                return Ok(Value::Null);
            }
            let (method, url) = if kind == "create" { (reqwest::Method::POST, collection.clone()) } else { (reqwest::Method::PATCH, item_url) };
            let if_match = if kind == "update" { etag } else { None };
            let saved = provider_json(method, &url, &access, Some(&domain::task_payload(&task)?), if_match, Some(&account.id)).await?;
            let title = task.get("taskListTitle").and_then(Value::as_str).unwrap_or_default();
            domain::normalize_task(&saved, list, title, &account.id).ok_or_else(|| "google_task_invalid_response".to_string())
        }
    })
    .await;
    match result {
        Ok(task) => {
            update_operation("taskOutbox", &id, json!({ "state": "succeeded", "result": task, "lastError": null }));
            json!({ "state": "synced", "task": task })
        }
        Err(message) => {
            let state = domain::outbox_failure_state(&message, attempts);
            update_operation("taskOutbox", &id, json!({ "state": state, "lastError": message }));
            json!({ "state": state, "task": task })
        }
    }
}

async fn retry(account: &Account) {
    for operation in read_outbox("outbox") {
        let state = operation.get("state").and_then(Value::as_str).unwrap_or_default();
        if operation.get("accountId").and_then(Value::as_str) == Some(&account.id) && matches!(state, "pending" | "offline") {
            dispatch(account, &operation).await;
        }
    }
    for operation in read_outbox("taskOutbox") {
        let state = operation.get("state").and_then(Value::as_str).unwrap_or_default();
        if operation.get("accountId").and_then(Value::as_str) == Some(&account.id) && matches!(state, "pending" | "offline") {
            dispatch_task(account, &operation).await;
        }
    }
}

pub fn status() -> Value {
    if !secrets::available() {
        return json!({
            "available": false, "configured": false, "builtInClient": false, "connected": false,
            "access": "read", "pendingWrites": 0, "failedWrites": 0, "accounts": [],
        });
    }
    let accounts = read_accounts();
    let outbox: Vec<Value> = read_outbox("outbox").into_iter().chain(read_outbox("taskOutbox")).collect();
    let count = |account: &str, states: &[&str]| {
        outbox
            .iter()
            .filter(|op| op.get("accountId").and_then(Value::as_str) == Some(account) && states.contains(&op.get("state").and_then(Value::as_str).unwrap_or_default()))
            .count()
    };
    let errors = state().lock().expect("google lock").errors.clone();
    let list: Vec<Value> = accounts
        .iter()
        .map(|account| {
            let mut item = Map::new();
            item.insert("id".into(), json!(account.id));
            if let Some(email) = &account.email {
                item.insert("email".into(), json!(email));
            }
            item.insert("label".into(), json!(account.label));
            item.insert("access".into(), json!(account.access));
            if let Some(synced) = &account.last_synced_at {
                item.insert("lastSyncedAt".into(), json!(synced));
            }
            if let Some(error) = errors.get(&account.id) {
                item.insert("errorCode".into(), json!(error));
            }
            item.insert("pendingWrites".into(), json!(count(&account.id, &["pending", "offline"])));
            item.insert("failedWrites".into(), json!(count(&account.id, &["failed", "conflict"])));
            Value::Object(item)
        })
        .collect();
    let last = accounts.iter().filter_map(|account| account.last_synced_at.clone()).max();
    let mut out = Map::new();
    out.insert("available".into(), json!(true));
    out.insert("configured".into(), json!(!accounts.is_empty()));
    out.insert("builtInClient".into(), json!(builtin_client().is_some()));
    out.insert("connected".into(), json!(!accounts.is_empty()));
    out.insert("access".into(), json!(if accounts.iter().any(|a| a.access == "write") { "write" } else { "read" }));
    out.insert("pendingWrites".into(), json!(list.iter().map(|a| a["pendingWrites"].as_u64().unwrap_or(0)).sum::<u64>()));
    out.insert("failedWrites".into(), json!(list.iter().map(|a| a["failedWrites"].as_u64().unwrap_or(0)).sum::<u64>()));
    if let Some(first) = accounts.first() {
        out.insert("accountLabel".into(), json!(first.label));
    }
    out.insert("accounts".into(), Value::Array(list));
    if let Some(last) = last {
        out.insert("lastSyncedAt".into(), json!(last));
    }
    Value::Object(out)
}

async fn keep(client: (String, String), access_token: &str, refresh_token: &str, access: &str) -> Result<(), String> {
    let calendar = provider_json(reqwest::Method::GET, CALENDAR, access_token, None, None, None).await?;
    let email = text(&calendar, "id").filter(|id| id.contains('@'));
    let existing = email.as_ref().and_then(|email| read_accounts().into_iter().find(|account| account.email.as_ref() == Some(email)));
    let id = existing.as_ref().map(|account| account.id.clone()).unwrap_or_else(|| uuid::Uuid::new_v4().to_string());
    clear_tokens(Some(&id));
    state().lock().expect("google lock").errors.remove(&id);
    let label = text(&calendar, "summary").or_else(|| text(&calendar, "id")).unwrap_or_else(|| "Google".into());
    save_account(&Account {
        id,
        email,
        label,
        client_id: client.0,
        client_secret: client.1,
        refresh_token: refresh_token.to_string(),
        access: access.to_string(),
        last_synced_at: existing.and_then(|account| account.last_synced_at),
    })
}

pub async fn connect(input: &Value) -> Result<Value, String> {
    check_idle()?;
    if !secrets::available() {
        return Err("google_secure_storage_unavailable".into());
    }
    let typed_id = input.get("clientId").and_then(Value::as_str).unwrap_or_default();
    let typed_secret = input.get("clientSecret").and_then(Value::as_str).unwrap_or_default();
    let client = if !typed_id.trim().is_empty() || !typed_secret.trim().is_empty() {
        oauth::validate_client(typed_id, typed_secret)?
    } else {
        builtin_client().ok_or("google_client_missing")?
    };
    let access = if input.get("access") == Some(&json!("write")) { "write" } else { "read" };
    let (signal, mut cancel) = watch::channel(false);
    if let Some(previous) = state().lock().expect("google lock").consent.replace(signal) {
        let _ = previous.send(true);
    }
    let verifier = oauth::random_token(32);
    let state_token = format!("1.{}", oauth::random_token(24));
    let mut server = oauth::loopback(state_token.clone(), SUCCESS_PAGE).await?;
    let redirect_uri = server.redirect_uri.clone();
    let mut url = url::Url::parse(AUTHORIZE).expect("authorize endpoint");
    url.query_pairs_mut()
        .append_pair("client_id", &client.0)
        .append_pair("redirect_uri", &redirect_uri)
        .append_pair("response_type", "code")
        .append_pair("access_type", "offline")
        .append_pair("prompt", "select_account consent")
        .append_pair("scope", &domain::scopes(access).join(" "))
        .append_pair("state", &state_token)
        .append_pair("code_challenge", &oauth::pkce_challenge(&verifier))
        .append_pair("code_challenge_method", "S256");
    crate::platform::open_url(url.as_str())?;
    let code = server.wait(&mut cancel).await;
    drop(server);
    let code = code?;
    let tokens = oauth::request_token(
        TOKEN,
        &[
            ("client_id", &client.0),
            ("client_secret", &client.1),
            ("code", &code),
            ("code_verifier", &verifier),
            ("grant_type", "authorization_code"),
            ("redirect_uri", &redirect_uri),
        ],
    )
    .await?;
    let _busy = Busy::take()?;
    let access_token = tokens.get("access_token").and_then(Value::as_str);
    let refresh_token = tokens.get("refresh_token").and_then(Value::as_str);
    let (Some(access_token), Some(refresh_token)) = (access_token, refresh_token) else {
        return Err("google_refresh_token_missing".into());
    };
    keep(client, access_token, refresh_token, access).await?;
    Ok(status())
}

pub async fn adopt_grant(access_token: &str, refresh_token: &str, scope: Option<&str>) -> bool {
    let Some(access) = domain::granted_access(scope) else { return false };
    let Some(client) = builtin_client() else { return false };
    if !secrets::available() {
        return false;
    }
    let Ok(_busy) = Busy::take() else { return false };
    keep(client, access_token, refresh_token, access).await.is_ok()
}

pub async fn oauth_client() -> Option<(String, String)> {
    if let Some(client) = builtin_client() {
        return Some(client);
    }
    if !secrets::available() {
        return None;
    }
    read_accounts().into_iter().next().map(|account| (account.client_id, account.client_secret))
}

fn require_accounts() -> Result<Vec<Account>, String> {
    if !secrets::available() {
        return Err("google_secure_storage_unavailable".into());
    }
    let accounts = read_accounts();
    if accounts.is_empty() {
        return Err("google_not_connected".into());
    }
    Ok(accounts)
}

fn require_write_account(account_id: &str) -> Result<Account, String> {
    let account = require_accounts()?.into_iter().find(|item| item.id == account_id).ok_or("google_account_not_found")?;
    if account.access != "write" {
        return Err("google_write_consent_required".into());
    }
    Ok(account)
}

pub async fn sync() -> Result<Value, String> {
    check_idle()?;
    let accounts = require_accounts()?;
    let _busy = Busy::take()?;
    let mut events = Vec::new();
    let mut tasks = Vec::new();
    let mut synced = Vec::new();
    for account in &accounts {
        let result = async {
            token(account).await?;
            retry(account).await;
            with_token(account, |access| async move {
                let (events, tasks) = futures_util::join!(fetch_events(&access, &account.id), fetch_tasks(&access, &account.id));
                Ok((events?, tasks?))
            })
            .await
        }
        .await;
        match result {
            Ok((account_events, account_tasks)) => {
                state().lock().expect("google lock").errors.remove(&account.id);
                events.extend(account_events);
                tasks.extend(account_tasks);
                synced.push(account.id.clone());
                update_account(&account.id, json!({ "lastSyncedAt": now_iso() }));
            }
            Err(error) => {
                state().lock().expect("google lock").errors.insert(account.id.clone(), error);
            }
        }
    }
    if synced.is_empty() {
        let error = state().lock().expect("google lock").errors.get(&accounts[0].id).cloned();
        return Err(error.unwrap_or_else(|| "google_sync_failed".into()));
    }
    let mut settled = domain::settled_writes(&read_outbox("outbox"));
    settled.extend(domain::settled_writes(&read_outbox("taskOutbox")));
    Ok(json!({ "events": events, "tasks": tasks, "syncedAccounts": synced, "settled": settled, "connection": status() }))
}

fn validate_write(input: &Value) -> Result<(), String> {
    let key = input.get("idempotencyKey").and_then(Value::as_str).unwrap_or_default();
    if key.trim().is_empty() || key.encode_utf16().count() > 256 {
        return Err("google_idempotency_invalid".into());
    }
    let event = &input["event"];
    if event.get("title").and_then(Value::as_str).unwrap_or_default().trim().is_empty() || event.get("calendarId") != Some(&json!("primary")) {
        return Err("google_event_invalid".into());
    }
    domain::event_payload(event)?;
    if input.get("kind") != Some(&json!("create")) && event.get("providerId").and_then(Value::as_str).unwrap_or_default().is_empty() {
        return Err("google_provider_id_required".into());
    }
    Ok(())
}

fn validate_task_write(input: &Value) -> Result<(), String> {
    let key = input.get("idempotencyKey").and_then(Value::as_str).unwrap_or_default();
    if key.trim().is_empty() || key.encode_utf16().count() > 256 {
        return Err("google_idempotency_invalid".into());
    }
    let task = &input["task"];
    let list = task.get("taskListId").and_then(Value::as_str).unwrap_or_default();
    if list.is_empty() || list.encode_utf16().count() > 1_024 {
        return Err("google_task_list_invalid".into());
    }
    domain::task_payload(task)?;
    let provider = task.get("providerId").and_then(Value::as_str).unwrap_or_default();
    if input.get("kind") != Some(&json!("create")) && (provider.is_empty() || provider.starts_with("pending:")) {
        return Err("google_provider_id_required".into());
    }
    Ok(())
}

fn request_without_overwrite(input: &Value, item_key: &str, item: Value) -> Value {
    let mut request = input.clone();
    if let Some(map) = request.as_object_mut() {
        map.shift_remove("overwrite");
        map.insert(item_key.into(), item);
    }
    request
}

fn new_operation(account_id: &str, request: &Value) -> Value {
    json!({
        "id": uuid::Uuid::new_v4().to_string(),
        "accountId": account_id,
        "input": request,
        "state": "pending",
        "attempts": 0,
        "createdAt": now_iso(),
    })
}

fn replace_operation(key: &str, outbox: &[Value], id: &str, operation: Option<&Value>) {
    let list = outbox
        .iter()
        .filter_map(|item| {
            if item.get("id").and_then(Value::as_str) == Some(id) {
                operation.cloned()
            } else {
                Some(item.clone())
            }
        })
        .collect();
    persist_outbox(key, list);
}

pub async fn write(input: &Value) -> Result<Value, String> {
    check_idle()?;
    let account_id = input.pointer("/event/accountId").and_then(Value::as_str).unwrap_or_default();
    let account = require_write_account(account_id)?;
    check_idle()?;
    let overwrite = input.get("overwrite") == Some(&Value::Bool(true));
    let mut event = if overwrite { domain::without_etag(&input["event"]) } else { input["event"].clone() };
    if input.get("kind") == Some(&json!("create")) {
        let key = input.get("idempotencyKey").and_then(Value::as_str).unwrap_or_default();
        event["providerId"] = json!(domain::event_id(key));
    }
    let request = request_without_overwrite(input, "event", event);
    validate_write(&request)?;
    let key = request["idempotencyKey"].as_str().unwrap_or_default().to_string();
    let outbox = read_outbox("outbox");
    let stored = outbox.iter().find(|op| op.pointer("/input/idempotencyKey").and_then(Value::as_str) == Some(&key)).cloned();
    let edited = stored.as_ref().is_some_and(|stored| stored["input"].to_string() != request.to_string());
    let mut existing = stored.clone();
    if let Some(stored) = stored.as_ref().filter(|stored| stored["state"] == "succeeded") {
        if !edited {
            return Ok(json!({ "state": "synced", "event": stored.get("result").cloned().unwrap_or(Value::Null) }));
        }
        let finished = domain::finished_write_target(stored.get("result"), &request["event"]).ok_or("google_idempotency_collision")?;
        let mut next = stored.clone();
        next["input"] = request_without_overwrite(&request, "event", finished);
        next["input"]["kind"] = json!("update");
        next["reached"] = json!(false);
        if let Some(map) = next.as_object_mut() {
            map.shift_remove("result");
        }
        existing = Some(next);
    }
    let mut operation = existing.clone().unwrap_or_else(|| new_operation(&account.id, &request));
    if existing.is_none() {
        let mut list = outbox.clone();
        list.push(operation.clone());
        persist_outbox("outbox", list);
    }
    if let (Some(existing), true) = (existing.as_ref(), edited) {
        let attempts = existing.get("attempts").and_then(Value::as_u64).unwrap_or(0);
        let reached = existing.get("reached") == Some(&Value::Bool(true)) || (existing.pointer("/input/kind") == Some(&json!("create")) && attempts > 0);
        let existing_id = existing["id"].as_str().unwrap_or_default().to_string();
        let merged = domain::merge_queued_write(
            existing.pointer("/input/kind").and_then(Value::as_str).unwrap_or_default(),
            &existing["input"]["event"],
            reached,
            request["kind"].as_str().unwrap_or_default(),
            &request["event"],
            overwrite,
        );
        let Some((kind, item)) = merged else {
            replace_operation("outbox", &outbox, &existing_id, None);
            return Ok(json!({ "state": "synced", "event": null }));
        };
        operation = existing.clone();
        operation["input"] = json!({ "kind": kind, "idempotencyKey": key, "event": item });
        operation["state"] = json!("pending");
        operation["attempts"] = json!(0);
        operation["reached"] = json!(reached);
        if let Some(map) = operation.as_object_mut() {
            map.shift_remove("lastError");
        }
        replace_operation("outbox", &outbox, &existing_id, Some(&operation));
    }
    let _busy = Busy::take()?;
    Ok(dispatch(&account, &operation).await)
}

pub async fn write_task(input: &Value) -> Result<Value, String> {
    check_idle()?;
    let account_id = input.pointer("/task/accountId").and_then(Value::as_str).unwrap_or_default();
    let account = require_write_account(account_id)?;
    check_idle()?;
    let overwrite = input.get("overwrite") == Some(&Value::Bool(true));
    let task = if overwrite { domain::without_etag(&input["task"]) } else { input["task"].clone() };
    let request = request_without_overwrite(input, "task", task);
    let key = request.get("idempotencyKey").and_then(Value::as_str).unwrap_or_default().to_string();
    let outbox = read_outbox("taskOutbox");
    let stored = outbox.iter().find(|op| op.pointer("/input/idempotencyKey").and_then(Value::as_str) == Some(&key)).cloned();
    let succeeded = stored.as_ref().is_some_and(|stored| stored["state"] == "succeeded");
    let finished = if succeeded { domain::finished_write_target(stored.as_ref().and_then(|s| s.get("result")), &request["task"]) } else { None };
    let provider = request.pointer("/task/providerId").and_then(Value::as_str).unwrap_or_default();
    if request["kind"] == "delete" && provider.starts_with("pending:") && !succeeded {
        if let Some(stored) = &stored {
            replace_operation("taskOutbox", &outbox, stored["id"].as_str().unwrap_or_default(), None);
        }
        return Ok(json!({ "state": "synced", "task": null }));
    }
    let checked = match &finished {
        Some(finished) => {
            let mut copy = request.clone();
            copy["task"]["providerId"] = finished["providerId"].clone();
            copy
        }
        None => request.clone(),
    };
    validate_task_write(&checked)?;
    let edited = stored.as_ref().is_some_and(|stored| stored["input"].to_string() != request.to_string());
    let mut existing = stored.clone();
    if let Some(stored) = stored.as_ref().filter(|_| succeeded) {
        if !edited {
            return Ok(json!({ "state": "synced", "task": stored.get("result").cloned().unwrap_or(Value::Null) }));
        }
        let finished = finished.clone().ok_or("google_idempotency_collision")?;
        let mut next = stored.clone();
        next["input"] = request_without_overwrite(&request, "task", finished);
        next["input"]["kind"] = json!("update");
        if let Some(map) = next.as_object_mut() {
            map.shift_remove("result");
        }
        existing = Some(next);
    }
    let mut operation = existing.clone().unwrap_or_else(|| new_operation(&account.id, &request));
    if existing.is_none() {
        let mut list = outbox.clone();
        list.push(operation.clone());
        persist_outbox("taskOutbox", list);
    }
    if let (Some(existing), true) = (existing.as_ref(), edited) {
        let existing_id = existing["id"].as_str().unwrap_or_default().to_string();
        let merged = domain::merge_queued_write(
            existing.pointer("/input/kind").and_then(Value::as_str).unwrap_or_default(),
            &existing["input"]["task"],
            false,
            request["kind"].as_str().unwrap_or_default(),
            &request["task"],
            overwrite,
        );
        let Some((kind, item)) = merged else {
            replace_operation("taskOutbox", &outbox, &existing_id, None);
            return Ok(json!({ "state": "synced", "task": null }));
        };
        operation = existing.clone();
        operation["input"] = json!({ "kind": kind, "idempotencyKey": key, "task": item });
        operation["state"] = json!("pending");
        operation["attempts"] = json!(0);
        if let Some(map) = operation.as_object_mut() {
            map.shift_remove("lastError");
        }
        replace_operation("taskOutbox", &outbox, &existing_id, Some(&operation));
    }
    let _busy = Busy::take()?;
    Ok(dispatch_task(&account, &operation).await)
}

pub fn discard_conflict(input: &Value) -> Result<Value, String> {
    let key = input.get("idempotencyKey").and_then(Value::as_str).ok_or("google_idempotency_invalid")?.to_string();
    check_idle()?;
    let keep = |operation: &Value| operation["state"] != "conflict" || operation.pointer("/input/idempotencyKey").and_then(Value::as_str) != Some(&key);
    persist_outbox("outbox", read_outbox("outbox").into_iter().filter(keep).collect());
    persist_outbox("taskOutbox", read_outbox("taskOutbox").into_iter().filter(keep).collect());
    Ok(status())
}

pub async fn disconnect(input: &Value) -> Result<Value, String> {
    check_idle()?;
    let accounts = read_accounts();
    check_idle()?;
    let target = input.get("accountId").and_then(Value::as_str);
    let targets: Vec<Account> = accounts.iter().filter(|account| target.is_none_or(|id| account.id == id)).cloned().collect();
    if target.is_some() && targets.is_empty() {
        return Err("google_account_not_found".into());
    }
    let _busy = Busy::take()?;
    futures_util::future::join_all(targets.iter().map(|account| {
        oauth::http().post(REVOKE).form(&[("token", account.refresh_token.as_str())]).timeout(Duration::from_secs(30)).send()
    }))
    .await;
    let removed: Vec<String> = targets.iter().map(|account| account.id.clone()).collect();
    {
        let mut current = state().lock().expect("google lock");
        for id in &removed {
            current.tokens.remove(id);
            current.errors.remove(id);
        }
    }
    if removed.len() == accounts.len() {
        settings().clear_in(STORE);
        return Ok(status());
    }
    let gone = |value: &Value, key: &str| value.get(key).and_then(Value::as_str).is_some_and(|id| removed.iter().any(|r| r == id));
    set("accounts", Value::Array(stored_accounts().into_iter().filter(|a| !gone(a, "id")).collect()));
    persist_outbox("outbox", read_outbox("outbox").into_iter().filter(|op| !gone(op, "accountId")).collect());
    persist_outbox("taskOutbox", read_outbox("taskOutbox").into_iter().filter(|op| !gone(op, "accountId")).collect());
    Ok(status())
}
