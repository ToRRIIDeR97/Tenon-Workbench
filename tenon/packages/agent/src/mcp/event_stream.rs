use std::sync::{Arc, Mutex, MutexGuard, PoisonError};
use std::time::Duration;

use reqwest::{Method, Url};
use serde_json::Value;
use tenon_engine::llm::parse;
use tokio::sync::oneshot;

use super::events::Events;
use super::failure::Failure;
use super::oauth::Challenge;
use super::session::Session;
use super::streamable::Remote;

const RECONNECT_MS: u64 = 3000;

#[derive(Default)]
struct Known {
    version: Option<String>,
    challenge: Challenge,
    endpoint: Option<Url>,
}

pub struct EventStream {
    remote: Remote,
    known: Mutex<Known>,
}

enum Stop {
    Broken(String),
    Refused(Failure),
    SignIn,
}

struct Opening(Option<oneshot::Sender<Result<(), Failure>>>);

impl Opening {
    fn tell(&mut self, result: Result<(), Failure>) {
        if let Some(opening) = self.0.take() {
            let _ = opening.send(result);
        }
    }
}

fn failed(message: &str) -> Failure {
    Failure::plain(format!("SSE error: {message}"))
}

impl EventStream {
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

    pub async fn start(&self, session: &Arc<Session>) -> Result<(), Failure> {
        let (opening, opened) = oneshot::channel();
        let following = session.clone();
        session.spawn(async move {
            if let Some(stream) = following.event_stream() {
                stream.follow(&following, Opening(Some(opening))).await;
            }
        });
        opened.await.unwrap_or_else(|_| Err(Failure::closed()))
    }

    async fn follow(&self, session: &Arc<Session>, mut opening: Opening) {
        let mut wait_ms = RECONNECT_MS;
        let mut signed_in = false;
        loop {
            match self.read(session, &mut opening, &mut wait_ms).await {
                Stop::Broken(message) => {
                    opening.tell(Err(failed(&message)));
                    tokio::time::sleep(Duration::from_millis(wait_ms)).await;
                }
                Stop::SignIn if !signed_in => {
                    let challenge = self.known().challenge.clone();
                    if let Err(failure) = self.remote.sign_in(&challenge, false).await {
                        opening.tell(Err(failure));
                        return;
                    }
                    signed_in = true;
                    wait_ms = RECONNECT_MS;
                }
                Stop::SignIn => {
                    opening.tell(Err(failed("Non-200 status code (401)")));
                    return;
                }
                Stop::Refused(failure) => {
                    opening.tell(Err(failure));
                    return;
                }
            }
        }
    }

    async fn read(&self, session: &Arc<Session>, opening: &mut Opening, wait_ms: &mut u64) -> Stop {
        let version = self.known().version.clone();
        let mut headers = self.remote.headers(None, version.as_deref());
        headers.set("accept", "text/event-stream");
        let (web, url) = (&self.remote.web, &self.remote.url);
        let mut answer = match web.send(Method::GET, url, &headers, None).await {
            Ok(answer) => answer,
            Err(failure) => return Stop::Broken(failure.to_string()),
        };
        let status = answer.status();
        if let Some(header) = answer.header("www-authenticate").filter(|_| status == 401) {
            self.known().challenge = Challenge::read(Some(&header));
        }
        if status == 401 && self.remote.account.is_some() {
            return Stop::SignIn;
        }
        let problem = match status {
            204 => Some("Server sent HTTP 204, not reconnecting".to_owned()),
            200 => {
                let kind = answer.header("content-type").unwrap_or_default();
                let problem = "Invalid content type, expected \"text/event-stream\"";
                (!kind.starts_with("text/event-stream")).then(|| problem.to_owned())
            }
            _ => Some(format!("Non-200 status code ({status})")),
        };
        if let Some(problem) = problem {
            let problem = answer.unfollowed().unwrap_or(problem);
            return Stop::Refused(failed(&problem));
        }
        let mut events = Events::default();
        loop {
            let chunk = match answer.response.chunk().await {
                Ok(Some(chunk)) => chunk,
                Ok(None) => return Stop::Broken("undefined".to_owned()),
                Err(error) => {
                    let failure = super::web::explain(&error, &self.remote.url);
                    return Stop::Broken(failure.to_string());
                }
            };
            let found = events.feed(&chunk);
            *wait_ms = events.retry_ms.unwrap_or(*wait_ms);
            for event in found {
                match event.name.as_deref() {
                    Some("endpoint") => match self.point(&event.data) {
                        Ok(()) => opening.tell(Ok(())),
                        Err(failure) => {
                            opening.tell(Err(failure.clone()));
                            session.ended();
                            return Stop::Refused(failure);
                        }
                    },
                    None | Some("message") => {
                        if let Some(message) = parse(&event.data) {
                            session.receive(&message);
                        }
                    }
                    Some(_) => {}
                }
            }
        }
    }

    fn point(&self, address: &str) -> Result<(), Failure> {
        let endpoint = self.remote.url.join(address).map_err(|_| {
            let base = &self.remote.url;
            Failure::plain(format!(
                "\"{address}\" cannot be parsed as a URL against \"{base}\"."
            ))
        })?;
        if endpoint.origin() != self.remote.url.origin() {
            let origin = endpoint.origin().ascii_serialization();
            let start = "Endpoint origin does not match connection origin";
            return Err(Failure::plain(format!("{start}: {origin}")));
        }
        self.known().endpoint = Some(endpoint);
        Ok(())
    }

    pub async fn send(&self, message: &Value) -> Result<(), Failure> {
        let mut signed_in = false;
        loop {
            let (endpoint, version) = {
                let known = self.known();
                (known.endpoint.clone(), known.version.clone())
            };
            let endpoint = endpoint.ok_or_else(|| Failure::plain("Not connected"))?;
            let mut headers = self.remote.headers(None, version.as_deref());
            headers.set("content-type", "application/json");
            let body = Some(message.to_string());
            let web = &self.remote.web;
            let answer = web.send(Method::POST, &endpoint, &headers, body).await?;
            if answer.ok() {
                return Ok(());
            }
            let status = answer.status();
            if status == 401 && self.remote.account.is_some() && !signed_in {
                let challenge = Challenge::read(answer.header("www-authenticate").as_deref());
                self.known().challenge = challenge.clone();
                self.remote.sign_in(&challenge, false).await?;
                signed_in = true;
                continue;
            }
            let unfollowed = answer.unfollowed();
            let text = unfollowed.or(answer.response.text().await.ok());
            let text = text.unwrap_or_else(|| "null".into());
            return Err(Failure::plain(format!(
                "Error POSTing to endpoint (HTTP {status}): {text}"
            )));
        }
    }
}
