use std::time::Duration;

use reqwest::header::{
    HeaderMap, ACCEPT, ACCEPT_LANGUAGE, CONTENT_LENGTH, CONTENT_TYPE, USER_AGENT,
};
use reqwest::{redirect, Client, Response, StatusCode};
use serde_json::{json, Map, Value};
use tenon_engine::json::js_trim;
use tenon_engine::planner::image::base64_encode;

use super::args::{decode, maybe, need, text, Field, Kind};
use super::glob::given;
use super::{ask_any, failed, files, Attachment, Host, Output, Result, ToolError};
use crate::html::{to_markdown, to_text};

const FIELDS: [Field; 3] = [
    need("url", Kind::Text),
    maybe("format", Kind::Choice(&["text", "markdown", "html"])),
    maybe("timeout", Kind::Number),
];
const MAX_BYTES: usize = 5 * 1024 * 1024;
const MAX_REDIRECTS: usize = 126;
const DEFAULT_SECONDS: f64 = 30.0;
const MAX_SECONDS: f64 = 120.0;
const BROWSER: &str = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/143.0.0.0 Safari/537.36";
const ACCEPT_TEXT: &str = "text/plain;q=1.0, text/markdown;q=0.9, text/html;q=0.8, */*;q=0.1";
const ACCEPT_HTML: &str = "text/html;q=1.0, application/xhtml+xml;q=0.9, text/plain;q=0.8, text/markdown;q=0.7, */*;q=0.1";
const ACCEPT_MARKDOWN: &str =
    "text/markdown;q=1.0, text/x-markdown;q=0.9, text/plain;q=0.8, text/html;q=0.7, */*;q=0.1";

pub fn client() -> reqwest::Result<Client> {
    let redirects = redirect::Policy::limited(MAX_REDIRECTS);
    Client::builder().redirect(redirects).referer(false).build()
}

pub(super) fn transport(error: &reqwest::Error, method: &str, url: &str) -> ToolError {
    let reason = if error.is_builder() {
        "InvalidUrl error"
    } else {
        "Transport error"
    };
    ToolError::Failed(format!("{reason} ({method} {url})"))
}

pub(super) fn accepted(answer: Response, method: &str, url: &str) -> Result<Response> {
    if answer.status().is_success() {
        return Ok(answer);
    }
    let status = answer.status().as_u16();
    failed(format!(
        "StatusCode: non 2xx status code ({status} {method} {url})"
    ))
}

fn header<'a>(headers: &'a HeaderMap, name: &str) -> &'a str {
    let value = headers.get(name).and_then(|value| value.to_str().ok());
    value.unwrap_or_default()
}

async fn collect(mut answer: Response, url: &str) -> Result<Vec<u8>> {
    let too_large = || failed("Response too large (exceeds 5MB limit)");
    let declared = header(answer.headers(), CONTENT_LENGTH.as_str()).parse::<usize>();
    if declared.is_ok_and(|size| size > MAX_BYTES) {
        return too_large();
    }
    let mut body = Vec::new();
    loop {
        let chunk = answer.chunk().await;
        let Some(chunk) = chunk.map_err(|error| transport(&error, "GET", url))? else {
            return Ok(body);
        };
        if body.len() + chunk.len() > MAX_BYTES {
            return too_large();
        }
        body.extend_from_slice(&chunk);
    }
}

async fn fetch(client: &Client, url: &str, accept: &str) -> Result<(String, Vec<u8>)> {
    let send = |agent: &'static str| {
        let request = client.get(url).header(USER_AGENT, agent);
        let request = request.header(ACCEPT, accept);
        request.header(ACCEPT_LANGUAGE, "en-US,en;q=0.9").send()
    };
    let lost = |error: reqwest::Error| transport(&error, "GET", url);
    let mut answer = send(BROWSER).await.map_err(lost)?;
    let challenged = header(answer.headers(), "cf-mitigated") == "challenge";
    if answer.status() == StatusCode::FORBIDDEN && challenged {
        answer = send("tenon").await.map_err(lost)?;
    }
    let answer = accepted(answer, "GET", url)?;
    let status = answer.status();
    if status == StatusCode::NO_CONTENT || status == StatusCode::RESET_CONTENT {
        let status = status.as_u16();
        return failed(format!(
            "EmptyBody: can not create stream from empty body ({status} GET {url})"
        ));
    }
    let kind = header(answer.headers(), CONTENT_TYPE.as_str()).to_owned();
    Ok((kind, collect(answer, url).await?))
}

fn is_image(mime: &str) -> bool {
    mime.starts_with("image/") && mime != "image/svg+xml" && mime != "image/vnd.fastbidsheet"
}

fn wait(args: &Map<String, Value>) -> Duration {
    let seconds = args.get("timeout").and_then(Value::as_f64);
    let seconds = seconds.unwrap_or(DEFAULT_SECONDS);
    Duration::from_secs_f64(seconds.clamp(0.0, MAX_SECONDS))
}

pub async fn run<H: Host>(host: &H, client: &Client, args: Value) -> Result<Output> {
    let mut args = decode("webfetch", args, &FIELDS)?;
    args.entry("format").or_insert_with(|| "markdown".into());
    let (url, format) = (text(&args, "url"), text(&args, "format"));
    if !url.starts_with("http://") && !url.starts_with("https://") {
        return failed("URL must start with http:// or https://");
    }
    ask_any(
        host,
        "webfetch",
        url,
        given(&args, &["url", "format", "timeout"]),
    )
    .await?;

    let accept = match format {
        "text" => ACCEPT_TEXT,
        "html" => ACCEPT_HTML,
        _ => ACCEPT_MARKDOWN,
    };
    let wait = wait(&args);
    let fetched = tokio::time::timeout(wait, fetch(client, url, accept));
    let fetched = if wait.is_zero() {
        None
    } else {
        fetched.await.ok()
    };
    let Some(fetched) = fetched else {
        return failed("Request timed out");
    };
    let (kind, body) = fetched?;
    let mime = js_trim(kind.split(';').next().unwrap_or_default()).to_lowercase();
    let title = format!("{url} ({kind})");
    if is_image(&mime) {
        return Ok(Output {
            title,
            output: "Image fetched successfully".into(),
            metadata: json!({}),
            attachments: vec![Attachment {
                url: format!("data:{mime};base64,{}", base64_encode(&body)),
                mime,
            }],
        });
    }
    let content = files::split_bom(&String::from_utf8_lossy(&body)).text;
    let is_page = kind.contains("text/html");
    let output = match format {
        "markdown" if is_page => to_markdown(&content).map_err(ToolError::Failed)?,
        "text" if is_page => to_text(&content),
        _ => content,
    };
    Ok(Output {
        title,
        output,
        metadata: json!({}),
        attachments: Vec::new(),
    })
}
