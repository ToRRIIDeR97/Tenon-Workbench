use std::sync::{Arc, Mutex, MutexGuard, PoisonError};
use std::time::Duration;

use reqwest::{Method, Url};
use serde_json::Value;
use tenon_engine::llm::parse;

use super::events::Events;
use super::failure::Failure;
use super::oauth::{authorize, Account, Challenge, Outcome, SignIn};
use super::session::{is_message, is_reply, Session};
use super::web::{Answer, Headers, Web};

const FIRST_DELAY_MS: f64 = 1000.0;
const DELAY_GROWTH: f64 = 1.5;
const MAX_RETRIES: i32 = 2;

pub enum Rejection {
    Expired(String),
    Failed(Failure),
}

impl From<Failure> for Rejection {
    fn from(failure: Failure) -> Self {
        Self::Failed(failure)
    }
}

#[derive(Default)]
struct Known {
    session: Option<String>,
    version: Option<String>,
    challenge: Challenge,
    signed_in: bool,
    last_challenge: Option<String>,
    retry_ms: Option<u64>,
}

pub struct Remote {
    pub web: Arc<Web>,
    pub url: Url,
    pub headers: Headers,
    pub account: Option<Arc<Account>>,
}

pub struct Streamable {
    remote: Remote,
    known: Mutex<Known>,
}

struct Listening {
    last_id: Option<String>,
    resumable: bool,
}

fn failed(message: &str) -> Failure {
    Failure::plain(format!("Streamable HTTP error: {message}"))
}

fn media_type(header: Option<&str>) -> Option<String> {
    let header = header?;
    let essence = header.split(';').next()?.trim().to_ascii_lowercase();
    (!essence.is_empty() && !header.contains(',')).then_some(essence)
}

impl Remote {
    pub fn headers(&self, session: Option<&str>, version: Option<&str>) -> Headers {
        let mut headers = Headers::default();
        let token = self.account.as_ref().and_then(|account| account.token());
        if let Some(token) = token {
            headers.set("authorization", &format!("Bearer {token}"));
        }
        if let Some(session) = session {
            headers.set("mcp-session-id", session);
        }
        if let Some(version) = version {
            headers.set("mcp-protocol-version", version);
        }
        headers.with(&self.headers)
    }

    pub async fn sign_in(&self, challenge: &Challenge, bare: bool) -> Result<(), Failure> {
        let account = self.account.as_ref().ok_or_else(Failure::unauthorized)?;
        account.remember(challenge);
        let headers = Headers::default();
        let sign_in = SignIn {
            web: &self.web,
            headers: if bare { &headers } else { &self.headers },
            url: &self.url,
            challenge,
            code: None,
        };
        match authorize(account, &sign_in).await? {
            Outcome::Authorized => Ok(()),
            Outcome::Redirect => Err(Failure::unauthorized()),
        }
    }
}

impl Streamable {
    pub fn new(remote: Remote) -> Self {
        Self {
            remote,
            known: Mutex::default(),
        }
    }

    fn known(&self) -> MutexGuard<'_, Known> {
        self.known.lock().unwrap_or_else(PoisonError::into_inner)
    }

    pub fn set_version(&self, version: &str) {
        self.known().version = Some(version.to_owned());
    }

    pub fn drop_session(&self, expired: &str) -> bool {
        let mut known = self.known();
        let current = known.session.as_deref() == Some(expired);
        if current {
            known.session = None;
        }
        current
    }

    fn headers(&self) -> Headers {
        let known = self.known();
        let session = known.session.clone();
        let version = known.version.clone();
        drop(known);
        self.remote.headers(session.as_deref(), version.as_deref())
    }

    pub async fn send(
        &self,
        session: &Arc<Session>,
        message: &Value,
        may_recover: bool,
    ) -> Result<(), Rejection> {
        let starting = message["method"] == "notifications/initialized";
        let answer = loop {
            let mut headers = self.headers();
            let used = headers.get("mcp-session-id").map(str::to_owned);
            headers.set("content-type", "application/json");
            headers.set("accept", "application/json, text/event-stream");
            let (web, url) = (&self.remote.web, &self.remote.url);
            let body = Some(message.to_string());
            let answer = web.send(Method::POST, url, &headers, body).await?;
            if let Some(given) = answer.header("mcp-session-id") {
                let mut known = self.known();
                if !given.is_empty() && (used.is_none() || known.session == used) {
                    known.session = Some(given);
                }
            }
            if answer.ok() {
                break answer;
            }
            if let (404, Some(used), true, false) = (answer.status(), used, may_recover, starting) {
                return Err(Rejection::Expired(used));
            }
            self.refused(answer).await?;
        };
        {
            let mut known = self.known();
            known.signed_in = false;
            known.last_challenge = None;
        }
        if answer.status() == 202 {
            if starting {
                listen(session, None);
            }
            return Ok(());
        }
        if message.get("method").is_none() || message.get("id").is_none() {
            return Ok(());
        }
        let kind = answer.header("content-type");
        match media_type(kind.as_deref()).as_deref() {
            Some("text/event-stream") => {
                let session = session.clone();
                session.clone().spawn(async move {
                    follow(&session, answer, false).await;
                });
            }
            Some("application/json") => {
                let body = answer.response.text().await.unwrap_or_default();
                let body = parse(&body)
                    .ok_or_else(|| Failure::plain("The server sent an answer that is not JSON"))?;
                let messages = match body {
                    Value::Array(messages) => messages,
                    message => vec![message],
                };
                if !messages.iter().all(is_message) {
                    let message = "The server sent an answer that is not a JSON-RPC message";
                    return Err(Failure::plain(message).into());
                }
                for message in &messages {
                    session.receive(message);
                }
            }
            _ => {
                let kind = kind.unwrap_or_else(|| "null".to_owned());
                let message = format!("Unexpected content type: {kind}");
                return Err(failed(&message).into());
            }
        }
        Ok(())
    }

    async fn refused(&self, answer: Answer) -> Result<(), Failure> {
        let status = answer.status();
        let unfollowed = answer.unfollowed();
        let header = answer.header("www-authenticate");
        let challenge = Challenge::read(header.as_deref());
        let text = answer.response.text().await;
        if status == 401 && self.remote.account.is_some() {
            if self.known().signed_in {
                let message = "Server returned 401 after successful authentication";
                return Err(failed(message));
            }
            self.known().challenge = challenge.clone();
            self.remote.sign_in(&challenge, false).await?;
            self.known().signed_in = true;
            return Ok(());
        }
        let short = challenge.error.as_deref() == Some("insufficient_scope");
        if status == 403 && self.remote.account.is_some() && short {
            let wanted = {
                let mut known = self.known();
                if known.last_challenge == header {
                    let message = "Server returned 403 after trying upscoping";
                    return Err(failed(message));
                }
                known.challenge.scope = challenge.scope.or(known.challenge.scope.take());
                known.challenge.metadata = challenge.metadata.or(known.challenge.metadata.take());
                known.last_challenge = header;
                known.challenge.clone()
            };
            return self.remote.sign_in(&wanted, true).await;
        }
        let text = unfollowed.or(text.ok()).unwrap_or_else(|| "null".into());
        Err(failed(&format!("Error POSTing to endpoint: {text}")))
    }

    async fn open(&self, last_id: Option<&str>) -> Result<Option<Answer>, Failure> {
        let mut signed_in = false;
        loop {
            let mut headers = self.headers();
            headers.set("accept", "text/event-stream");
            if let Some(last_id) = last_id {
                headers.set("last-event-id", last_id);
            }
            let (web, url) = (&self.remote.web, &self.remote.url);
            let answer = web.send(Method::GET, url, &headers, None).await?;
            match answer.status() {
                _ if answer.ok() => return Ok(Some(answer)),
                401 if self.remote.account.is_some() && !signed_in => {
                    let challenge = self.known().challenge.clone();
                    self.remote.sign_in(&challenge, false).await?;
                    signed_in = true;
                }
                405 => return Ok(None),
                _ => return Err(failed("Failed to open SSE stream")),
            }
        }
    }

    fn delay(&self, attempt: i32) -> Duration {
        let grown = FIRST_DELAY_MS * DELAY_GROWTH.powi(attempt);
        let asked = self.known().retry_ms.map(Duration::from_millis);
        asked.unwrap_or_else(|| Duration::from_secs_f64(grown / 1000.0))
    }
}

fn listen(session: &Arc<Session>, last_id: Option<String>) {
    let session = session.clone();
    session.clone().spawn(async move {
        let Some(web) = session.streamable() else {
            return;
        };
        if let Ok(Some(answer)) = web.open(last_id.as_deref()).await {
            follow(&session, answer, true).await;
        }
    });
}

async fn follow(session: &Arc<Session>, answer: Answer, resumable: bool) {
    let Some(web) = session.streamable() else {
        return;
    };
    let mut listening = Listening {
        last_id: None,
        resumable,
    };
    let mut answer = answer;
    loop {
        if web.read(session, answer, &mut listening).await {
            return;
        }
        let mut attempt = 0;
        answer = loop {
            if attempt >= MAX_RETRIES {
                return;
            }
            tokio::time::sleep(web.delay(attempt)).await;
            match web.open(listening.last_id.as_deref()).await {
                Ok(Some(answer)) => break answer,
                Ok(None) => return,
                Err(_) => attempt += 1,
            }
        };
        listening = Listening {
            last_id: None,
            resumable: true,
        };
    }
}

impl Streamable {
    async fn read(
        &self,
        session: &Arc<Session>,
        mut answer: Answer,
        listening: &mut Listening,
    ) -> bool {
        let mut events = Events::default();
        let mut answered = false;
        while let Ok(Some(chunk)) = answer.response.chunk().await {
            let found = events.feed(&chunk);
            if events.retry_ms.is_some() {
                self.known().retry_ms = events.retry_ms;
            }
            for event in found {
                if let Some(id) = event.id.filter(|id| !id.is_empty()) {
                    listening.last_id = Some(id);
                    listening.resumable = true;
                }
                let plain = event.name.as_deref().is_none_or(|name| name == "message");
                let message = parse(&event.data).filter(|_| plain);
                if let Some(message) = message.filter(is_message) {
                    answered |= is_reply(&message);
                    session.receive(&message);
                }
            }
        }
        answered || !listening.resumable
    }
}
