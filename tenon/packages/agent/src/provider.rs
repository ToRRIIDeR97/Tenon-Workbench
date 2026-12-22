use std::time::{Duration, SystemTime, UNIX_EPOCH};

use reqwest::{Client, Response, Url};
use serde_json::Value;
use tenon_engine::llm::aws::{sign, Credentials};
use tenon_engine::llm::failure::{
    from_status, from_transport, invalid_output, invalid_request, Failure, Received, Sent,
};
use tenon_engine::llm::url::component;
use tenon_engine::llm::{body, Decoder, Event, Fault, Protocol};
use tenon_engine::yaml::dump::iso_string;

const MAX_RETRIES: i32 = 2;

#[derive(Clone)]
pub enum Auth {
    Headers(Vec<(String, Option<String>)>),
    Aws(Credentials),
}

pub struct Connection {
    pub label: String,
    pub protocol: Protocol,
    pub base_url: String,
    pub query: Vec<(String, String)>,
    pub auth: Auth,
}

#[derive(Debug)]
pub struct Prepared {
    pub url: String,
    pub headers: Vec<(String, String)>,
    pub body: String,
}

fn path(protocol: Protocol, model: &str) -> String {
    match protocol {
        Protocol::AnthropicMessages => "/messages".to_owned(),
        Protocol::BedrockConverse => format!("/model/{}/converse-stream", component(model)),
        Protocol::Gemini => format!("/models/{model}:streamGenerateContent?alt=sse"),
        Protocol::OpenAiChat | Protocol::OpenRouterChat => "/chat/completions".to_owned(),
        Protocol::OpenAiResponses => "/responses".to_owned(),
    }
}

fn set_query(url: &mut Url, name: &str, value: &str) {
    let mut found = false;
    let mut pairs: Vec<(String, String)> = Vec::new();
    for (known, current) in url.query_pairs() {
        if known != name {
            pairs.push((known.into_owned(), current.into_owned()));
        } else if !std::mem::replace(&mut found, true) {
            pairs.push((known.into_owned(), value.to_owned()));
        }
    }
    if !found {
        pairs.push((name.to_owned(), value.to_owned()));
    }
    url.query_pairs_mut().clear().extend_pairs(pairs);
}

fn set_header(headers: &mut Vec<(String, String)>, name: &str, value: Option<&str>) {
    let name = name.to_ascii_lowercase();
    let known = headers.iter().position(|(known, _)| *known == name);
    match (known, value) {
        (Some(at), Some(value)) => headers[at].1 = value.to_owned(),
        (Some(at), None) => drop(headers.remove(at)),
        (None, Some(value)) => headers.push((name, value.to_owned())),
        (None, None) => {}
    }
}

fn strings(record: &Value) -> impl Iterator<Item = (&str, &str)> {
    let fields = record.as_object().into_iter().flatten();
    fields.filter_map(|(name, value)| Some((name.as_str(), value.as_str()?)))
}

fn now_ms() -> f64 {
    let elapsed = SystemTime::now().duration_since(UNIX_EPOCH);
    elapsed.map_or(0.0, |elapsed| elapsed.as_millis() as f64)
}

fn aws_time(now: f64) -> Option<String> {
    let text = iso_string(now)?.replace([':', '-'], "");
    Some(format!("{}Z", text.split('.').next()?))
}

pub fn prepare(connection: &Connection, request: &Value, now: f64) -> Result<Prepared, Failure> {
    let body = body(connection.protocol, request)
        .map_err(|message| invalid_request(&message))?
        .text;
    let model = request["model"]["id"].as_str().unwrap_or_default();
    let base = connection.base_url.trim_end_matches('/');
    let mut url = Url::parse(&format!("{base}{}", path(connection.protocol, model)))
        .map_err(|_| invalid_request("The provider's address is not a valid URL"))?;
    let configured = connection.query.iter();
    let configured = configured.map(|(name, value)| (name.as_str(), value.as_str()));
    for (name, value) in configured.chain(strings(&request["http"]["query"])) {
        set_query(&mut url, name, value);
    }

    let mut headers = Vec::new();
    if connection.protocol == Protocol::AnthropicMessages {
        set_header(&mut headers, "anthropic-version", Some("2023-06-01"));
    }
    for (name, value) in strings(&request["http"]["headers"]) {
        set_header(&mut headers, name, Some(value));
    }
    match &connection.auth {
        Auth::Headers(auth) => {
            for (name, value) in auth {
                set_header(&mut headers, name, value.as_deref());
            }
        }
        Auth::Aws(credentials) => {
            headers = aws_time(now)
                .and_then(|now| sign(url.as_str(), &body, &headers, credentials, &now))
                .ok_or_else(|| invalid_request("Bedrock Converse SigV4 signing failed"))?;
        }
    }
    set_header(&mut headers, "content-type", Some("application/json"));
    Ok(Prepared {
        url: url.into(),
        headers,
        body,
    })
}

fn cause(error: reqwest::Error) -> String {
    let error = error.without_url();
    let mut text = error.to_string();
    let mut source = std::error::Error::source(&error);
    while let Some(inner) = source {
        text = format!("{text}: {inner}");
        source = inner.source();
    }
    text
}

fn received_headers(response: &Response) -> Vec<(String, String)> {
    let mut headers: Vec<(String, String)> = Vec::new();
    for (name, value) in response.headers() {
        let value = String::from_utf8_lossy(value.as_bytes());
        match headers.iter_mut().find(|(known, _)| known == name.as_str()) {
            Some((_, current)) => *current = format!("{current}, {value}"),
            None => headers.push((name.as_str().to_owned(), value.into_owned())),
        }
    }
    headers.sort();
    headers
}

async fn send(client: &Client, prepared: &Prepared) -> Result<Response, Failure> {
    let sent = Sent {
        method: "POST",
        url: &prepared.url,
        headers: &prepared.headers,
    };
    let mut request = client.post(&prepared.url).body(prepared.body.clone());
    for (name, value) in &prepared.headers {
        request = request.header(name, value);
    }
    let response = request.send().await.map_err(|error| {
        let kind = if error.is_timeout() {
            "Timeout"
        } else {
            "TransportError"
        };
        from_transport(&sent, &cause(error), kind)
    })?;
    let status = response.status().as_u16();
    if status < 400 {
        return Ok(response);
    }
    let headers = received_headers(&response);
    let body = response.text().await.ok();
    let received = Received {
        status,
        headers: &headers,
        body: body.as_deref(),
    };
    Err(from_status(&sent, &received, now_ms()))
}

async fn send_with_retries(client: &Client, prepared: &Prepared) -> Result<Response, Failure> {
    let mut attempt = 0;
    loop {
        let failure = match send(client, prepared).await {
            Ok(response) => return Ok(response),
            Err(failure) => failure,
        };
        let delay = failure
            .retry_delay(attempt, rand::random())
            .filter(|_| attempt < MAX_RETRIES);
        let Some(delay) = delay else {
            return Err(failure);
        };
        tokio::time::sleep(Duration::from_secs_f64(delay / 1000.0)).await;
        attempt += 1;
    }
}

pub async fn stream(
    client: &Client,
    connection: &Connection,
    request: &Value,
    mut on_event: impl FnMut(Event),
) -> Result<(), Failure> {
    let label = &connection.label;
    let prepared = prepare(connection, request, now_ms())?;
    let mut response = send_with_retries(client, &prepared).await?;
    let mut framing = connection.protocol.framing();
    let store = request["providerOptions"]["openai"]["store"].as_bool();
    let mut decoder = Decoder::new(connection.protocol, store);
    let fault = |fault: Fault, frame: Option<&str>| match fault {
        Fault::Event => invalid_output(&format!("Invalid {label} stream event"), label, frame),
        Fault::Output { message, raw } => invalid_output(&message, label, raw.as_deref()),
    };
    while !framing.ended() {
        let chunk = response.chunk().await.map_err(|error| {
            let message = format!("Failed to read {label} stream");
            invalid_output(&message, label, Some(&cause(error)))
        })?;
        let Some(chunk) = chunk else { break };
        for frame in framing.feed(&chunk).map_err(|found| fault(found, None))? {
            let events = decoder
                .frame(&frame)
                .map_err(|found| fault(found, Some(&frame)))?;
            events.into_iter().for_each(&mut on_event);
            if decoder.done() {
                decoder.halt().into_iter().for_each(&mut on_event);
                return Ok(());
            }
        }
    }
    decoder.halt().into_iter().for_each(on_event);
    Ok(())
}
