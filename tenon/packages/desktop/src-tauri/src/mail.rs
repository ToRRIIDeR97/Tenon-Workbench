use crate::endpoint::{self, Endpoint, Handler};
use crate::google_calendar;
use crate::imap;
use crate::logging::{self, Level};
use crate::oauth::{self, Flow};
use crate::secrets;
use crate::store::settings;
use base64::engine::general_purpose::{STANDARD, URL_SAFE_NO_PAD};
use base64::Engine;
use hyper::StatusCode;
use serde::Serialize;
use serde_json::{json, Value};
use std::collections::HashMap;
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};
use tokio::sync::watch;

const STORE: &str = "tenon.mail";
const GOOGLE_AUTHORIZE: &str = "https://accounts.google.com/o/oauth2/v2/auth";
const GOOGLE_TOKEN: &str = "https://oauth2.googleapis.com/token";
const MICROSOFT_AUTHORIZE: &str = "https://login.microsoftonline.com/common/oauth2/v2.0/authorize";
const MICROSOFT_TOKEN: &str = "https://login.microsoftonline.com/common/oauth2/v2.0/token";
const GMAIL: &str = "https://gmail.googleapis.com/gmail/v1/users/me";
const GRAPH: &str = "https://graph.microsoft.com/v1.0/me";
const GMAIL_SCOPES: [&str; 2] = ["https://www.googleapis.com/auth/gmail.readonly", "https://www.googleapis.com/auth/gmail.compose"];
const GRAPH_SCOPES: [&str; 3] = ["Mail.Read", "Mail.ReadWrite", "offline_access"];
const RESULT_LIMIT: usize = 20;
const TEXT_LIMIT: usize = 50_000;
const BODY_LIMIT: usize = 256 * 1024;
const FAILED_PAGE: &str = "<p>Sign-in could not be completed. You can close this window.</p>";
const SUCCESS_PAGE: &str = "<p>Your mail account is connected. You can close this window.</p>";

#[derive(Serialize, Clone)]
pub struct Summary {
    pub id: String,
    pub subject: String,
    pub from: String,
    pub date: String,
    pub snippet: String,
}

#[derive(Serialize)]
pub struct Thread {
    pub id: String,
    pub messages: Vec<Value>,
}

fn microsoft_client() -> Option<&'static str> {
    option_env!("MAIN_VITE_MICROSOFT_CLIENT_ID").map(str::trim).filter(|id| !id.is_empty())
}

#[derive(Default)]
struct State {
    consent: Option<watch::Sender<bool>>,
    tokens: HashMap<String, (String, Instant)>,
}

fn state() -> &'static Mutex<State> {
    static STATE: std::sync::OnceLock<Mutex<State>> = std::sync::OnceLock::new();
    STATE.get_or_init(Default::default)
}

fn read() -> Vec<Value> {
    settings()
        .get_in(STORE, "accounts")
        .and_then(|value| value.as_array().cloned())
        .unwrap_or_default()
        .into_iter()
        .filter(|item| {
            item.get("id").is_some_and(Value::is_string)
                && matches!(item.get("provider").and_then(Value::as_str), Some("gmail" | "outlook" | "imap"))
        })
        .collect()
}

fn field<'a>(item: &'a Value, key: &str) -> &'a str {
    item.get(key).and_then(Value::as_str).unwrap_or_default()
}

fn save(account: Value) {
    let mut accounts: Vec<Value> = read()
        .into_iter()
        .filter(|item| !(field(item, "provider") == field(&account, "provider") && field(item, "address").eq_ignore_ascii_case(field(&account, "address"))))
        .collect();
    accounts.push(account);
    settings().set_in(STORE, "accounts", Value::Array(accounts));
}

fn update(id: &str, key: &str, value: Value) {
    let accounts: Vec<Value> = read()
        .into_iter()
        .map(|mut item| {
            if field(&item, "id") == id {
                item[key] = value.clone();
            }
            item
        })
        .collect();
    settings().set_in(STORE, "accounts", Value::Array(accounts));
}

pub fn accounts() -> Value {
    Value::Array(read().iter().map(|item| json!({ "id": item["id"], "provider": item["provider"], "address": item["address"] })).collect())
}

pub fn available() -> Value {
    json!({
        "secureStorage": secrets::available(),
        "gmail": google_calendar::builtin_client().is_some(),
        "outlook": microsoft_client().is_some(),
        "imap": true,
    })
}

async fn token_request(endpoint: &str, form: &[(&str, &str)]) -> Result<Value, String> {
    let response = oauth::http()
        .post(endpoint)
        .form(form)
        .timeout(Duration::from_secs(30))
        .send()
        .await
        .map_err(|_| "mail_token_exchange_failed".to_string())?;
    let ok = response.status().is_success();
    let value: Value = response.json().await.unwrap_or(Value::Null);
    if !ok || value.get("error").is_some() || value.get("access_token").and_then(Value::as_str).is_none() {
        return Err("mail_token_exchange_failed".into());
    }
    Ok(value)
}

struct Grant {
    access_token: String,
    refresh_token: String,
    scope: Option<String>,
}

async fn authorize(endpoint: &str, token_endpoint: &str, client_id: &str, client_secret: Option<&str>, scopes: &[&str], extra: &[(&str, &str)], host: &'static str, cancel: &mut watch::Receiver<bool>) -> Result<Grant, String> {
    let verifier = oauth::random_token(32);
    let state_token = oauth::random_token(24);
    let flow = Flow { prefix: "mail", host, path: "/", success_page: SUCCESS_PAGE, failed_page: FAILED_PAGE, csp: "default-src 'none'" };
    let mut server = oauth::loopback_with(state_token.clone(), flow).await?;
    let redirect_uri = server.redirect_uri.clone();
    let mut url = url::Url::parse(endpoint).expect("authorize endpoint");
    {
        let mut query = url.query_pairs_mut();
        query
            .append_pair("client_id", client_id)
            .append_pair("redirect_uri", &redirect_uri)
            .append_pair("response_type", "code")
            .append_pair("scope", &scopes.join(" "))
            .append_pair("state", &state_token)
            .append_pair("code_challenge", &oauth::pkce_challenge(&verifier))
            .append_pair("code_challenge_method", "S256");
        for (key, value) in extra {
            query.append_pair(key, value);
        }
    }
    crate::platform::open_url(url.as_str())?;
    let code = server.wait(cancel).await;
    drop(server);
    let code = code?;
    let mut form = vec![("client_id", client_id), ("code", code.as_str()), ("code_verifier", verifier.as_str()), ("grant_type", "authorization_code"), ("redirect_uri", redirect_uri.as_str())];
    let tokens = match client_secret {
        Some(secret) => {
            form.push(("client_secret", secret));
            oauth::request_token(token_endpoint, &form).await?
        }
        None => token_request(token_endpoint, &form).await?,
    };
    let access_token = tokens.get("access_token").and_then(Value::as_str).filter(|t| !t.is_empty());
    let refresh_token = tokens.get("refresh_token").and_then(Value::as_str).filter(|t| !t.is_empty());
    let (Some(access_token), Some(refresh_token)) = (access_token, refresh_token) else {
        return Err("mail_refresh_token_missing".into());
    };
    Ok(Grant { access_token: access_token.into(), refresh_token: refresh_token.into(), scope: tokens.get("scope").and_then(Value::as_str).map(str::to_string) })
}

fn token_address(token: &str) -> Option<String> {
    let payload = token.split('.').nth(1)?;
    let claims: Value = serde_json::from_slice(&URL_SAFE_NO_PAD.decode(payload.trim_end_matches('=')).ok()?).ok()?;
    ["upn", "preferred_username", "unique_name", "email"].iter().find_map(|key| claims.get(key).and_then(Value::as_str).map(str::to_string))
}

pub async fn connect(kind: &str) -> Result<Value, String> {
    if !secrets::available() {
        return Err("mail_secure_storage_unavailable".into());
    }
    let (signal, mut cancel) = watch::channel(false);
    if let Some(previous) = state().lock().expect("mail lock").consent.replace(signal) {
        let _ = previous.send(true);
    }
    if kind == "gmail" {
        let (client_id, client_secret) = google_calendar::builtin_client().ok_or("mail_gmail_unavailable")?;
        let mut scopes: Vec<&str> = GMAIL_SCOPES.to_vec();
        scopes.extend(crate::google_domain::scopes("write"));
        let extra = [("access_type", "offline"), ("prompt", "select_account consent"), ("include_granted_scopes", "true")];
        let grant = authorize(GOOGLE_AUTHORIZE, GOOGLE_TOKEN, &client_id, Some(&client_secret), &scopes, &extra, "127.0.0.1", &mut cancel).await?;
        let profile: Value = async {
            oauth::http().get(format!("{GMAIL}/profile")).bearer_auth(&grant.access_token).timeout(Duration::from_secs(30)).send().await.ok()?.json().await.ok()
        }
        .await
        .unwrap_or(Value::Null);
        save(json!({
            "id": uuid::Uuid::new_v4().to_string(),
            "provider": "gmail",
            "address": profile.get("emailAddress").and_then(Value::as_str).unwrap_or("Gmail"),
            "refreshToken": secrets::encrypt(&grant.refresh_token)?,
        }));
        google_calendar::adopt_grant(&grant.access_token, &grant.refresh_token, grant.scope.as_deref()).await;
        return Ok(accounts());
    }
    let client_id = microsoft_client().ok_or("mail_outlook_unavailable")?;
    let grant = authorize(MICROSOFT_AUTHORIZE, MICROSOFT_TOKEN, client_id, None, &GRAPH_SCOPES, &[("prompt", "select_account")], "localhost", &mut cancel).await?;
    save(json!({
        "id": uuid::Uuid::new_v4().to_string(),
        "provider": "outlook",
        "address": token_address(&grant.access_token).unwrap_or_else(|| "Outlook".into()),
        "refreshToken": secrets::encrypt(&grant.refresh_token)?,
    }));
    Ok(accounts())
}

pub async fn add_imap(input: &Value) -> Result<Value, String> {
    if !secrets::available() {
        return Err("mail_secure_storage_unavailable".into());
    }
    let host = field(input, "host").trim().to_string();
    let user = field(input, "user").trim().to_string();
    let password = field(input, "password").to_string();
    let port = input.get("port").and_then(|value| value.as_f64().or_else(|| value.as_str().and_then(|text| text.trim().parse().ok()))).unwrap_or(0.0);
    if host.is_empty() || user.is_empty() || password.is_empty() || port.fract() != 0.0 || port <= 0.0 || port > 65_535.0 {
        return Err("mail_imap_invalid".into());
    }
    let secure = input.get("secure") != Some(&Value::Bool(false));
    let id = uuid::Uuid::new_v4().to_string();
    imap::verify(&imap::Settings { host: host.clone(), port: port as u16, secure, user: user.clone(), password: password.clone() }).await?;
    settings().set_in(STORE, &format!("imap-password:{id}"), json!(secrets::encrypt(&password)?));
    let address = input.get("address").and_then(Value::as_str).map(str::trim).filter(|text| !text.is_empty()).unwrap_or(&user).to_string();
    save(json!({ "id": id, "provider": "imap", "address": address, "imap": { "host": host, "port": port as u16, "secure": secure, "user": user } }));
    Ok(accounts())
}

pub fn remove(id: &str) -> Value {
    settings().set_in(STORE, "accounts", Value::Array(read().into_iter().filter(|item| field(item, "id") != id).collect()));
    settings().delete_in(STORE, &format!("imap-password:{id}"));
    state().lock().expect("mail lock").tokens.remove(id);
    accounts()
}

enum Provider {
    Gmail(String),
    Graph(String),
    Imap(imap::Settings),
}

fn cached(id: &str) -> Option<String> {
    let current = state().lock().expect("mail lock");
    current.tokens.get(id).filter(|(_, expires)| *expires > Instant::now()).map(|(token, _)| token.clone())
}

fn remember(id: &str, token: &str, expires_in: i64) {
    let lifetime = expires_in - 60;
    if lifetime > 0 {
        state().lock().expect("mail lock").tokens.insert(id.into(), (token.into(), Instant::now() + Duration::from_secs(lifetime as u64)));
    }
}

async fn provider(selector: Option<&str>) -> Result<Provider, String> {
    let accounts = read();
    let account = match selector {
        Some(selector) => accounts.iter().find(|item| field(item, "id") == selector || field(item, "address").eq_ignore_ascii_case(selector)).ok_or("mail_account_not_found")?,
        None => accounts.first().ok_or("mail_no_account")?,
    };
    let id = field(account, "id").to_string();
    let refresh = || secrets::decrypt(field(account, "refreshToken")).map_err(|_| "mail_reconnect_required".to_string());
    match field(account, "provider") {
        "gmail" => {
            if let Some(token) = cached(&id) {
                return Ok(Provider::Gmail(token));
            }
            let (client_id, client_secret) = google_calendar::builtin_client().ok_or("mail_reconnect_required")?;
            let refresh_token = refresh()?;
            let tokens = oauth::request_token(GOOGLE_TOKEN, &[("client_id", &client_id), ("client_secret", &client_secret), ("refresh_token", &refresh_token), ("grant_type", "refresh_token")]).await?;
            let token = tokens.get("access_token").and_then(Value::as_str).ok_or("google_reconnect_required")?.to_string();
            if let Some(rotated) = tokens.get("refresh_token").and_then(Value::as_str) {
                update(&id, "refreshToken", json!(secrets::encrypt(rotated)?));
            }
            remember(&id, &token, tokens.get("expires_in").and_then(Value::as_i64).unwrap_or(0));
            Ok(Provider::Gmail(token))
        }
        "outlook" => {
            if let Some(token) = cached(&id) {
                return Ok(Provider::Graph(token));
            }
            let client_id = microsoft_client().ok_or("mail_reconnect_required")?;
            let refresh_token = refresh()?;
            let scope = GRAPH_SCOPES.join(" ");
            let tokens = token_request(MICROSOFT_TOKEN, &[("client_id", client_id), ("grant_type", "refresh_token"), ("refresh_token", &refresh_token), ("scope", &scope)]).await?;
            let token = tokens["access_token"].as_str().unwrap_or_default().to_string();
            if let Some(rotated) = tokens.get("refresh_token").and_then(Value::as_str).filter(|t| !t.is_empty()) {
                update(&id, "refreshToken", json!(secrets::encrypt(rotated)?));
            }
            remember(&id, &token, tokens.get("expires_in").and_then(Value::as_i64).unwrap_or(3600));
            Ok(Provider::Graph(token))
        }
        _ => {
            let password = settings().get_in(STORE, &format!("imap-password:{id}"));
            let config = account.get("imap");
            let (Some(config), Some(password)) = (config, password.as_ref().and_then(Value::as_str)) else {
                return Err("mail_reconnect_required".into());
            };
            Ok(Provider::Imap(imap::Settings {
                host: field(config, "host").into(),
                port: config.get("port").and_then(Value::as_u64).unwrap_or(993) as u16,
                secure: config.get("secure") == Some(&Value::Bool(true)),
                user: field(config, "user").into(),
                password: secrets::decrypt(password).map_err(|_| "mail_reconnect_required".to_string())?,
            }))
        }
    }
}

async fn call(prefix: &str, token: &str, method: reqwest::Method, url: &str, body: Option<Value>, graph: bool) -> Result<Value, String> {
    let mut request = oauth::http().request(method, url).bearer_auth(token).timeout(Duration::from_secs(30));
    if graph {
        request = request.header("Prefer", "outlook.body-content-type=\"text\"");
    }
    if let Some(body) = body {
        request = request.header("Content-Type", "application/json").body(body.to_string());
    }
    let response = request.send().await.map_err(|error| error.to_string())?;
    if !response.status().is_success() {
        return Err(format!("{prefix}_request_failed_{}", response.status().as_u16()));
    }
    response.json().await.map_err(|error| error.to_string())
}

fn with_query(base: &str, pairs: &[(&str, &str)]) -> String {
    let mut url = url::Url::parse(base).expect("mail endpoint");
    {
        let mut query = url.query_pairs_mut();
        for (key, value) in pairs {
            query.append_pair(key, value);
        }
    }
    url.to_string()
}

fn encode(value: &str) -> String {
    percent_encoding::utf8_percent_encode(value, percent_encoding::NON_ALPHANUMERIC).to_string()
}

fn header(headers: &Value, name: &str) -> String {
    headers
        .as_array()
        .into_iter()
        .flatten()
        .find(|item| field(item, "name").eq_ignore_ascii_case(name))
        .map(|item| field(item, "value").to_string())
        .unwrap_or_default()
}

fn flatten(part: &Value, out: &mut Vec<Value>) {
    out.push(part.clone());
    for child in part.get("parts").and_then(Value::as_array).into_iter().flatten() {
        flatten(child, out);
    }
}

fn base64url(data: &str) -> String {
    let clean = data.trim_end_matches('=').replace('+', "-").replace('/', "_");
    String::from_utf8_lossy(&URL_SAFE_NO_PAD.decode(clean).unwrap_or_default()).to_string()
}

fn gmail_text(part: Option<&Value>) -> String {
    let Some(part) = part else { return String::new() };
    let mut parts = Vec::new();
    flatten(part, &mut parts);
    let data = |kind: &str| parts.iter().find(|item| field(item, "mimeType") == kind && !field(&item["body"], "data").is_empty()).map(|item| field(&item["body"], "data").to_string());
    if let Some(plain) = data("text/plain") {
        return clip(base64url(&plain).trim());
    }
    if let Some(html) = data("text/html") {
        return clip(&html_to_text(&base64url(&html)));
    }
    String::new()
}

fn clip(text: &str) -> String {
    let units: Vec<u16> = text.encode_utf16().collect();
    if units.len() > TEXT_LIMIT {
        format!("{}…", String::from_utf16_lossy(&units[..TEXT_LIMIT]))
    } else {
        text.to_string()
    }
}

fn graph_address(value: &Value) -> String {
    let Some(email) = value.get("emailAddress") else { return String::new() };
    let name = field(email, "name");
    let address = field(email, "address");
    if !name.is_empty() && !address.is_empty() {
        format!("{name} <{address}>")
    } else if !address.is_empty() {
        address.into()
    } else {
        name.into()
    }
}

async fn graph_conversation(token: &str, id: &str) -> Result<Vec<Value>, String> {
    let filter = format!("conversationId eq '{}'", id.replace('\'', "''"));
    let url = with_query(&format!("{GRAPH}/messages"), &[("$filter", &filter), ("$top", "50"), ("$select", "id,from,toRecipients,receivedDateTime,body")]);
    let result = call("graph", token, reqwest::Method::GET, &url, None, true).await?;
    let mut list = result.get("value").and_then(Value::as_array).cloned().unwrap_or_default();
    list.sort_by(|left, right| field(left, "receivedDateTime").cmp(field(right, "receivedDateTime")));
    Ok(list)
}

async fn search(provider: Provider, query: &str) -> Result<Vec<Summary>, String> {
    match provider {
        Provider::Gmail(token) => {
            let limit = RESULT_LIMIT.to_string();
            let list = call("gmail", &token, reqwest::Method::GET, &with_query(&format!("{GMAIL}/messages"), &[("q", query), ("maxResults", &limit)]), None, false).await?;
            let mut seen = std::collections::HashSet::new();
            let first: Vec<(String, String)> = list
                .get("messages")
                .and_then(Value::as_array)
                .into_iter()
                .flatten()
                .filter_map(|item| {
                    let (id, thread) = (field(item, "id"), field(item, "threadId"));
                    (!id.is_empty() && !thread.is_empty() && seen.insert(thread.to_string())).then(|| (id.to_string(), thread.to_string()))
                })
                .collect();
            let requests = first.iter().map(|(id, thread)| {
                let token = token.clone();
                async move {
                    let url = format!("{GMAIL}/messages/{}?format=metadata&metadataHeaders=Subject&metadataHeaders=From&metadataHeaders=Date", encode(id));
                    let message = call("gmail", &token, reqwest::Method::GET, &url, None, false).await?;
                    let headers = &message["payload"]["headers"];
                    Ok::<_, String>(Summary {
                        id: message.get("threadId").and_then(Value::as_str).unwrap_or(thread).to_string(),
                        subject: header(headers, "Subject"),
                        from: header(headers, "From"),
                        date: header(headers, "Date"),
                        snippet: decode_entities(field(&message, "snippet")),
                    })
                }
            });
            futures_util::future::join_all(requests).await.into_iter().collect()
        }
        Provider::Graph(token) => {
            let search = format!("\"{}\"", query.replace('"', ""));
            let limit = RESULT_LIMIT.to_string();
            let url = with_query(&format!("{GRAPH}/messages"), &[("$search", &search), ("$top", &limit), ("$select", "id,conversationId,subject,from,receivedDateTime,bodyPreview")]);
            let result = call("graph", &token, reqwest::Method::GET, &url, None, true).await?;
            let mut seen = std::collections::HashSet::new();
            Ok(result
                .get("value")
                .and_then(Value::as_array)
                .into_iter()
                .flatten()
                .filter_map(|message| {
                    let id = message.get("conversationId").or_else(|| message.get("id")).and_then(Value::as_str)?;
                    if !seen.insert(id.to_string()) {
                        return None;
                    }
                    Some(Summary {
                        id: id.into(),
                        subject: field(message, "subject").into(),
                        from: graph_address(&message["from"]),
                        date: field(message, "receivedDateTime").into(),
                        snippet: field(message, "bodyPreview").into(),
                    })
                })
                .collect())
        }
        Provider::Imap(settings) => imap::search(&settings, query).await,
    }
}

async fn read_thread(provider: Provider, id: &str) -> Result<Thread, String> {
    match provider {
        Provider::Gmail(token) => {
            let thread = call("gmail", &token, reqwest::Method::GET, &format!("{GMAIL}/threads/{}?format=full", encode(id)), None, false).await?;
            let messages = thread
                .get("messages")
                .and_then(Value::as_array)
                .into_iter()
                .flatten()
                .map(|message| {
                    let headers = &message["payload"]["headers"];
                    json!({
                        "from": header(headers, "From"),
                        "to": header(headers, "To"),
                        "date": header(headers, "Date"),
                        "text": gmail_text(message.get("payload")),
                    })
                })
                .collect();
            Ok(Thread { id: thread.get("id").and_then(Value::as_str).unwrap_or(id).into(), messages })
        }
        Provider::Graph(token) => {
            let messages = graph_conversation(&token, id)
                .await?
                .iter()
                .map(|message| {
                    let body = &message["body"];
                    let content = field(body, "content");
                    let text = if field(body, "contentType").eq_ignore_ascii_case("html") { html_to_text(content) } else { content.trim().to_string() };
                    json!({
                        "from": graph_address(&message["from"]),
                        "to": message.get("toRecipients").and_then(Value::as_array).into_iter().flatten().map(graph_address).collect::<Vec<_>>().join(", "),
                        "date": field(message, "receivedDateTime"),
                        "text": clip(&text),
                    })
                })
                .collect();
            Ok(Thread { id: id.into(), messages })
        }
        Provider::Imap(settings) => imap::fetch_thread(&settings, id).await,
    }
}

pub struct Draft {
    pub to: String,
    pub subject: String,
    pub body: String,
    pub reply_to: Option<String>,
}

fn recipients(value: &str) -> Vec<String> {
    value.split([',', ';']).map(str::trim).filter(|item| !item.is_empty()).map(str::to_string).collect()
}

fn encode_header(value: &str) -> String {
    if value.bytes().all(|byte| (0x20..=0x7e).contains(&byte)) {
        value.into()
    } else {
        format!("=?UTF-8?B?{}?=", STANDARD.encode(value))
    }
}

pub fn rfc822(draft: &Draft) -> String {
    let line = |value: &str| regex::Regex::new(r"[\r\n]+").expect("line").replace_all(value, " ").trim().to_string();
    let body = regex::Regex::new(r"\r?\n").expect("newline").replace_all(&draft.body, "\r\n").to_string();
    [
        format!("To: {}", line(&recipients(&draft.to).join(", "))),
        format!("Subject: {}", encode_header(&line(&draft.subject))),
        format!("Date: {}", chrono::Utc::now().format("%a, %d %b %Y %H:%M:%S GMT")),
        "MIME-Version: 1.0".into(),
        "Content-Type: text/plain; charset=utf-8".into(),
        "Content-Transfer-Encoding: 8bit".into(),
        String::new(),
        body,
    ]
    .join("\r\n")
}

async fn create_draft(provider: Provider, draft: Draft) -> Result<String, String> {
    match provider {
        Provider::Gmail(token) => {
            let raw = URL_SAFE_NO_PAD.encode(rfc822(&draft));
            let mut message = json!({ "raw": raw });
            if let Some(thread) = &draft.reply_to {
                message["threadId"] = json!(thread);
            }
            let created = call("gmail", &token, reqwest::Method::POST, &format!("{GMAIL}/drafts"), Some(json!({ "message": message })), false).await?;
            created.get("id").and_then(Value::as_str).map(str::to_string).ok_or_else(|| "gmail_draft_failed".into())
        }
        Provider::Graph(token) => {
            let latest = match &draft.reply_to {
                Some(id) => graph_conversation(&token, id).await?.last().and_then(|message| message.get("id").and_then(Value::as_str)).map(str::to_string),
                None => None,
            };
            let (url, body) = match &latest {
                Some(latest) => (format!("{GRAPH}/messages/{}/createReply", encode(latest)), json!({ "comment": draft.body })),
                None => (
                    format!("{GRAPH}/messages"),
                    json!({
                        "subject": draft.subject,
                        "body": { "contentType": "Text", "content": draft.body },
                        "toRecipients": recipients(&draft.to).iter().map(|item| json!({ "emailAddress": { "address": item } })).collect::<Vec<_>>(),
                    }),
                ),
            };
            let created = call("graph", &token, reqwest::Method::POST, &url, Some(body), true).await?;
            created.get("id").and_then(Value::as_str).map(str::to_string).ok_or_else(|| "graph_draft_failed".into())
        }
        Provider::Imap(settings) => imap::append_draft(&settings, &rfc822(&draft)).await,
    }
}

pub fn html_to_text(html: &str) -> String {
    let mut text = html.to_string();
    for tag in ["script", "style", "head"] {
        text = regex::Regex::new(&format!(r"(?is)<{tag}[\s\S]*?</{tag}>")).expect("tag").replace_all(&text, "").to_string();
    }
    let text = regex::Regex::new(r"(?i)<br\s*/?>").expect("br").replace_all(&text, "\n");
    let text = regex::Regex::new(r"(?i)</(p|div|li|tr|h[1-6]|blockquote)>").expect("block").replace_all(&text, "\n");
    let text = regex::Regex::new(r"<[^>]+>").expect("tags").replace_all(&text, "");
    let text = decode_entities(&text);
    let text = regex::Regex::new(r"[ \t]+").expect("space").replace_all(&text, " ");
    let text = regex::Regex::new(r" *\n *").expect("lines").replace_all(&text, "\n");
    let text = regex::Regex::new(r"\n{3,}").expect("gaps").replace_all(&text, "\n\n");
    text.trim().to_string()
}

fn decode_entities(text: &str) -> String {
    regex::Regex::new(r"(?i)&(#x[0-9a-f]+|#\d+|[a-z]+);")
        .expect("entities")
        .replace_all(text, |found: &regex::Captures| {
            let code = &found[1];
            if let Some(number) = code.strip_prefix('#') {
                let value = match number.strip_prefix(['x', 'X']) {
                    Some(hex) => u32::from_str_radix(hex, 16).ok(),
                    None => number.parse().ok(),
                };
                return value.filter(|value| *value > 0).and_then(char::from_u32).map(String::from).unwrap_or_else(|| found[0].to_string());
            }
            match code.to_ascii_lowercase().as_str() {
                "amp" => "&".into(),
                "lt" => "<".into(),
                "gt" => ">".into(),
                "quot" => "\"".into(),
                "apos" => "'".into(),
                "nbsp" => " ".into(),
                _ => found[0].to_string(),
            }
        })
        .to_string()
}

async fn route(path: &str, input: &Value) -> Result<Value, String> {
    let account = input.get("account").and_then(Value::as_str).map(str::trim).filter(|text| !text.is_empty());
    let text = |key: &str| input.get(key).and_then(Value::as_str).filter(|value| !value.trim().is_empty()).map(str::to_string).ok_or_else(|| format!("mail_{key}_required"));
    match path {
        "/search" => {
            let query = text("query")?;
            Ok(json!({ "results": search(provider(account).await?, &query).await? }))
        }
        "/thread" => {
            let id = text("id")?;
            serde_json::to_value(read_thread(provider(account).await?, &id).await?).map_err(|error| error.to_string())
        }
        "/draft" => {
            let draft = Draft {
                to: text("to")?,
                subject: field(input, "subject").into(),
                body: field(input, "body").into(),
                reply_to: input.get("replyTo").and_then(Value::as_str).filter(|value| !value.is_empty()).map(str::to_string),
            };
            let id = create_draft(provider(account).await?, draft).await?;
            Ok(json!({ "id": id, "saved": "draft" }))
        }
        _ => Err("mail_unknown_route".into()),
    }
}

pub async fn start_endpoint() -> std::io::Result<Endpoint> {
    let handler: Handler = Arc::new(|path, input| {
        Box::pin(async move {
            match route(&path, &input).await {
                Ok(value) => (StatusCode::OK, value),
                Err(message) => {
                    logging::write("mail", "mail request failed", json!({ "route": path, "message": message }), Level::Warn);
                    (StatusCode::OK, json!({ "error": message }))
                }
            }
        })
    });
    endpoint::start(BODY_LIMIT, handler).await
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn converts_html_to_text() {
        assert_eq!(html_to_text("<style>x</style><p>Hi&nbsp;there</p><br>A &amp; B &#x41;"), "Hi there\n\nA & B A");
    }

    #[test]
    fn writes_rfc822_drafts() {
        let raw = rfc822(&Draft { to: "a@x.com; b@x.com".into(), subject: "Café\nnews".into(), body: "one\ntwo".into(), reply_to: None });
        assert!(raw.starts_with("To: a@x.com, b@x.com\r\nSubject: =?UTF-8?B?"));
        assert!(raw.ends_with("\r\n\r\none\r\ntwo"));
    }

    #[test]
    fn reads_outlook_addresses_from_tokens() {
        let payload = URL_SAFE_NO_PAD.encode(r#"{"preferred_username":"me@x.com"}"#);
        assert_eq!(token_address(&format!("h.{payload}.s")).as_deref(), Some("me@x.com"));
    }
}
