use std::time::Duration;

use reqwest::header::{ACCEPT, AUTHORIZATION, CONTENT_TYPE, USER_AGENT};
use reqwest::Client;
use serde_json::{json, Map, Value};
use tenon_engine::json::js_trim;
use tenon_engine::llm::url::component;

use super::args::{decode, maybe, need, text, Field, Kind};
use super::glob::given;
use super::webfetch::{accepted, transport};
use super::{ask_any, failed, Host, Output, Result, ToolError};

const FIELDS: [Field; 5] = [
    need("query", Kind::Text),
    maybe("numResults", Kind::Number),
    maybe("livecrawl", Kind::Choice(&["fallback", "preferred"])),
    maybe("type", Kind::Choice(&["auto", "fast", "deep"])),
    maybe("contextMaxCharacters", Kind::Number),
];
const WAIT: Duration = Duration::from_secs(25);
const MODEL_NAME_UNITS: usize = 100;
pub const EXA_URL: &str = "https://mcp.exa.ai/mcp";
pub const PARALLEL_URL: &str = "https://search.parallel.ai/mcp";

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Provider {
    Exa,
    Parallel,
}

pub struct Search<'a> {
    pub provider: Provider,
    pub thread_id: &'a str,
    pub model: Option<&'a str>,
    pub version: &'a str,
    pub key: Option<&'a str>,
    pub url: &'a str,
}

impl Provider {
    pub fn choose(setting: Option<&str>, exa: bool, parallel: bool, thread_id: &str) -> Self {
        match setting {
            Some("exa") => return Self::Exa,
            Some("parallel") => return Self::Parallel,
            _ if parallel => return Self::Parallel,
            _ if exa => return Self::Exa,
            _ => {}
        }
        let hash = thread_id
            .encode_utf16()
            .fold(0x811c_9dc5_u32, |hash, unit| {
                (hash ^ u32::from(unit)).wrapping_mul(0x0100_0193)
            });
        if thread_id.is_empty() || hash % 2 == 0 {
            Self::Exa
        } else {
            Self::Parallel
        }
    }

    fn name(self) -> &'static str {
        match self {
            Self::Exa => "exa",
            Self::Parallel => "parallel",
        }
    }

    fn label(self) -> &'static str {
        match self {
            Self::Exa => "Exa Web Search",
            Self::Parallel => "Parallel Web Search",
        }
    }
}

fn first_units(text: &str, limit: usize) -> &str {
    let mut units = 0;
    let end = text.char_indices().find(|(_, letter)| {
        units += letter.len_utf16();
        units > limit
    });
    &text[..end.map_or(text.len(), |(at, _)| at)]
}

fn call(search: &Search, args: &Map<String, Value>) -> (&'static str, Value) {
    let query = text(args, "query");
    let mut sent = Map::new();
    let mut set = |name: &str, value: Value| sent.insert(name.into(), value);
    if search.provider == Provider::Parallel {
        set("objective", query.into());
        set("search_queries", json!([query]));
        set("session_id", search.thread_id.into());
        let model = search.model.map(|name| first_units(name, MODEL_NAME_UNITS));
        set("model_name", json!(model));
        return ("web_search", sent.into());
    }
    let or = |name: &str, otherwise: &str| match text(args, name) {
        "" => otherwise.into(),
        value => value.into(),
    };
    let results = args.get("numResults");
    let results = results.filter(|count| count.as_f64() != Some(0.0));
    set("query", query.into());
    set("type", or("type", "auto"));
    set("numResults", results.cloned().unwrap_or(json!(8)));
    set("livecrawl", or("livecrawl", "fallback"));
    let limit = args.get("contextMaxCharacters").cloned();
    set("contextMaxCharacters", limit.unwrap_or_default());
    ("web_search_exa", sent.into())
}

fn payload(text: &str) -> Result<Option<String>> {
    let text = js_trim(text);
    if !text.starts_with('{') {
        return Ok(None);
    }
    let unreadable = || ToolError::Failed("The search service sent an unreadable answer".into());
    let data: Value = serde_json::from_str(text).map_err(|_| unreadable())?;
    let content = data["result"]["content"]
        .as_array()
        .ok_or_else(unreadable)?;
    let texts = content.iter().map(|item| {
        let text = item["text"].as_str().filter(|_| item["type"].is_string());
        text.ok_or_else(unreadable)
    });
    let texts = texts.collect::<Result<Vec<_>>>()?;
    let found = texts.into_iter().find(|text| !text.is_empty());
    Ok(found.map(str::to_owned))
}

fn answer(body: &str) -> Result<Option<String>> {
    if let Some(found) = payload(body)? {
        return Ok(Some(found));
    }
    for line in body.split('\n') {
        let Some(line) = line.strip_prefix("data: ") else {
            continue;
        };
        if let Some(found) = payload(line)? {
            return Ok(Some(found));
        }
    }
    Ok(None)
}

async fn request(
    client: &Client,
    search: &Search<'_>,
    args: &Map<String, Value>,
) -> Result<Option<String>> {
    let (tool, sent) = call(search, args);
    let body = json!({
        "jsonrpc": "2.0",
        "id": 1,
        "method": "tools/call",
        "params": { "name": tool, "arguments": sent },
    });
    let mut url = search.url.to_owned();
    if let (Provider::Exa, Some(key)) = (search.provider, search.key) {
        url += &format!("?exaApiKey={}", component(key));
    }
    let mut request = client
        .post(&url)
        .header(ACCEPT, "application/json, text/event-stream")
        .header(CONTENT_TYPE, "application/json")
        .body(body.to_string());
    if search.provider == Provider::Parallel {
        request = request.header(USER_AGENT, format!("opencode/{}", search.version));
        if let Some(key) = search.key {
            request = request.header(AUTHORIZATION, format!("Bearer {key}"));
        }
    }
    let shown = search.url;
    let Ok(sent) = tokio::time::timeout(WAIT, request.send()).await else {
        return failed(format!("{tool} request timed out"));
    };
    let sent = sent.map_err(|error| transport(&error, "POST", shown))?;
    let body = accepted(sent, "POST", shown)?.text().await;
    answer(&body.map_err(|error| transport(&error, "POST", shown))?)
}

pub async fn run<H: Host>(
    host: &H,
    client: &Client,
    search: &Search<'_>,
    args: Value,
) -> Result<Output> {
    let args = decode("websearch", args, &FIELDS)?;
    let query = text(&args, "query");
    let (label, provider) = (search.provider.label(), search.provider.name());
    let metadata = json!({ "provider": provider });
    let title = format!("{label} \"{query}\"");
    host.progress(Some(title), metadata.clone()).await;

    let names = FIELDS.map(|field| field.name);
    let mut asked = given(&args, &names);
    asked["provider"] = provider.into();
    ask_any(host, "websearch", query, asked).await?;

    let found = request(client, search, &args).await?;
    let none = || "No search results found. Please try a different query.".into();
    Ok(Output {
        title: format!("{label}: {query}"),
        output: found.unwrap_or_else(none),
        metadata,
        attachments: Vec::new(),
    })
}
