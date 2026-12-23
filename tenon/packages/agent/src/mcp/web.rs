use std::error::Error;
use std::io;

use reqwest::header::LOCATION;
use reqwest::redirect::Policy;
use reqwest::{Client, Method, Response, Url};
use serde_json::Value;

use super::failure::Failure;

const MAX_REDIRECTS: usize = 5;
const CLOSED: &str = "ECONNRESET: The socket connection was closed unexpectedly. For more information, pass `verbose: true` in the second argument to fetch()";
const REFUSED: &str = "ECONNREFUSED: Unable to connect. Is the computer able to access the url?";

#[derive(Clone, Debug, Default)]
pub struct Headers(Vec<(String, String)>);

impl Headers {
    pub fn of(record: &Value) -> Self {
        let mut headers = Self::default();
        for (name, value) in record.as_object().into_iter().flatten() {
            if let Some(value) = value.as_str() {
                headers.set(name, value);
            }
        }
        headers
    }

    pub fn set(&mut self, name: &str, value: &str) {
        let name = name.to_ascii_lowercase();
        match self.0.iter_mut().find(|(known, _)| *known == name) {
            Some((_, known)) => value.clone_into(known),
            None => self.0.push((name, value.to_owned())),
        }
    }

    pub fn with(mut self, others: &Self) -> Self {
        for (name, value) in &others.0 {
            self.set(name, value);
        }
        self
    }

    pub fn get(&self, name: &str) -> Option<&str> {
        let mut known = self.0.iter();
        let (_, value) = known.find(|(known, _)| known == name)?;
        Some(value)
    }
}

#[derive(Debug)]
pub struct Answer {
    pub response: Response,
    pub url: Url,
}

impl Answer {
    pub fn status(&self) -> u16 {
        self.response.status().as_u16()
    }

    pub fn ok(&self) -> bool {
        self.response.status().is_success()
    }

    pub fn header(&self, name: &str) -> Option<String> {
        let value = self.response.headers().get(name)?;
        Some(String::from_utf8_lossy(value.as_bytes()).into_owned())
    }

    fn target(&self) -> Option<Url> {
        if !matches!(self.status(), 301 | 302 | 303 | 307 | 308) {
            return None;
        }
        let location = self.response.headers().get(LOCATION)?;
        let location = String::from_utf8_lossy(location.as_bytes()).into_owned();
        self.url.join(&location).ok()
    }

    pub fn unfollowed(&self) -> Option<String> {
        let mut target = self.target()?;
        let _ = target.set_username("");
        let _ = target.set_password(None);
        target.set_query(None);
        target.set_fragment(None);
        if target.scheme() == "http" && self.url.scheme() == "https" {
            let _ = target.set_scheme("https");
            return Some(format!(
                "Redirect to plain http not followed; try {target} instead"
            ));
        }
        Some(format!("Redirect to {target} not followed"))
    }
}

pub struct Web {
    client: Client,
    following: Client,
}

fn within_origin(from: &Url, to: &Url) -> bool {
    if from.scheme() == to.scheme() && from.host() == to.host() && from.port() == to.port() {
        return true;
    }
    from.host() == to.host()
        && (from.scheme(), from.port()) == ("http", None)
        && (to.scheme(), to.port()) == ("https", None)
}

pub fn explain(error: &reqwest::Error, url: &Url) -> Failure {
    let mut source: Option<&(dyn Error + 'static)> = Some(error);
    let mut message = CLOSED.to_owned();
    while let Some(cause) = source {
        if cause.to_string().starts_with("dns error") {
            let host = url.host_str().unwrap_or_default();
            message = format!("getaddrinfo ENOTFOUND {host}");
            break;
        }
        let kind = cause.downcast_ref::<io::Error>().map(io::Error::kind);
        if kind == Some(io::ErrorKind::ConnectionRefused) {
            REFUSED.clone_into(&mut message);
        }
        source = cause.source();
    }
    if !matches!(url.scheme(), "http" | "https") {
        "protocol must be http:, https: or s3:".clone_into(&mut message);
    }
    Failure::Network(message)
}

impl Web {
    pub fn new(agent: &str) -> Result<Self, Failure> {
        let build = |policy| {
            let client = Client::builder().user_agent(agent).referer(false);
            let client = client.redirect(policy).build();
            client.map_err(|error| Failure::plain(error.to_string()))
        };
        Ok(Self {
            client: build(Policy::none())?,
            following: build(Policy::limited(20))?,
        })
    }

    pub fn following(&self) -> &Client {
        &self.following
    }

    pub async fn send(
        &self,
        method: Method,
        url: &Url,
        headers: &Headers,
        body: Option<String>,
    ) -> Result<Answer, Failure> {
        let mut url = url.clone();
        for followed in 0.. {
            let mut request = self.client.request(method.clone(), url.clone());
            for (name, value) in &headers.0 {
                request = request.header(name, value.as_bytes());
            }
            if let Some(body) = &body {
                request = request.body(body.clone());
            }
            let response = request.send().await;
            let response = response.map_err(|error| explain(&error, &url))?;
            let answer = Answer { response, url };
            let keeps_method = matches!(answer.status(), 307 | 308) || method == Method::GET;
            let target = answer.target().filter(|target| {
                let from = &answer.url;
                let has_login = !target.username().is_empty() || target.password().is_some();
                let same_login =
                    target.username() == from.username() && target.password() == from.password();
                within_origin(from, target) && (!has_login || same_login)
            });
            match target {
                Some(target) if keeps_method && followed < MAX_REDIRECTS => url = target,
                _ => return Ok(answer),
            }
        }
        unreachable!("the loop returns")
    }
}
